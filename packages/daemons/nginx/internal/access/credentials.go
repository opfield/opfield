package access

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"net/netip"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// Service token headers (Cloudflare Access style).
const (
	ServiceTokenIDHeader     = "Opfield-Access-Client-Id"
	ServiceTokenSecretHeader = "Opfield-Access-Client-Secret"
)

// serviceTokenIdentity is the identity of a known, unexpired service token the request presents (nil: none).
func (p *Policy) serviceTokenIdentity(r *http.Request, now time.Time) *Identity {
	clientID, secret := r.Header.Get(ServiceTokenIDHeader), r.Header.Get(ServiceTokenSecretHeader)
	if clientID == "" || secret == "" {
		return nil
	}
	token, ok := p.serviceTokens[clientID]
	if !ok || (token.expiresAt != 0 && now.Unix() >= token.expiresAt) {
		return nil
	}
	digest := sha256.Sum256([]byte(secret))
	if subtle.ConstantTimeCompare(digest[:], token.secretSHA256) != 1 {
		return nil
	}
	return &Identity{Method: MethodServiceToken, Sub: token.id}
}

// Verified basic credentials are remembered for a while, so bcrypt runs once per credentials and not per request.
const (
	basicCacheTTL     = 5 * time.Minute
	basicCacheEntries = 4096
)

// Wrong basic credentials are counted per (list, client address) and per (list, username), from the first failure for
// basicFailureWindow. Over a limit the credentials are not checked for the rest of the window; credentials verified
// before keep working from the cache.
const (
	basicFailureWindow       = 15 * time.Minute
	basicAddressFailureLimit = 20
	basicUserFailureLimit    = 50
	basicFailureEntries      = 16384
	// A wrong credential is remembered briefly: a browser sends it again with every request of the page, and the
	// challenge after the check sees it once more. It is checked and counted once.
	basicRejectedTTL = 10 * time.Second
	// Comparisons waiting for a slot: more are refused at once, and a wait ends after basicSlotWait.
	basicMaxWaiting = 64
	basicSlotWait   = 2 * time.Second
	// The cost of the hash an unknown username is compared against: the list's own cost, at most this.
	basicMaxDummyCost = 14
)

// basicVerifier checks basic authentication credentials against a list's bcrypt hashes.
type basicVerifier struct {
	mu       sync.Mutex
	verified map[[32]byte]time.Time
	rejected map[[32]byte]time.Time
	// failures per (list, client address) and per (list, username).
	byAddress failureCounter
	byUser    failureCounter
	// slots bounds the bcrypt comparisons running at once; waiting counts the comparisons waiting for one.
	slots    chan struct{}
	waiting  atomic.Int64
	maxWait  int64
	slotWait time.Duration

	dummyMu sync.Mutex
	dummies map[int][]byte
}

func newBasicVerifier() *basicVerifier {
	return &basicVerifier{
		verified:  make(map[[32]byte]time.Time),
		rejected:  make(map[[32]byte]time.Time),
		byAddress: newFailureCounter(basicAddressFailureLimit, basicFailureWindow, basicFailureEntries),
		byUser:    newFailureCounter(basicUserFailureLimit, basicFailureWindow, basicFailureEntries),
		slots:     make(chan struct{}, max(runtime.NumCPU(), 2)),
		maxWait:   basicMaxWaiting,
		slotWait:  basicSlotWait,
		dummies:   make(map[int][]byte),
	}
}

// identity is the list user whose credentials the request's Authorization header carries (nil: none, wrong, or not
// checked because the client address or the username is over its failure limit or the checks are busy).
func (b *basicVerifier) identity(list *List, client netip.Addr, r *http.Request, now time.Time) *Identity {
	header := r.Header.Get("Authorization")
	username, password, ok := r.BasicAuth()
	if !ok || username == "" {
		return nil
	}
	var hash, reference string
	referenceName := ""
	found := false
	for name, candidate := range list.users {
		if subtle.ConstantTimeCompare([]byte(name), []byte(username)) == 1 {
			hash, found = candidate, true
		}
		if reference == "" || name < referenceName {
			reference, referenceName = candidate, name
		}
	}
	key := sha256.Sum256([]byte(list.ID + "\x00" + header + "\x00" + hash))
	if found && b.cached(b.verified, key, now) {
		return &Identity{Method: MethodBasic, Sub: username, List: list.ID}
	}
	if b.cached(b.rejected, key, now) {
		return nil
	}
	addressKey, hasAddress := failureAddressKey(list.ID, client)
	userKey := userCounterKey(list.ID, username)
	if b.overLimit(addressKey, hasAddress, userKey, now) {
		return nil
	}
	if !b.acquire() {
		return nil
	}
	var err error
	if found {
		err = bcrypt.CompareHashAndPassword([]byte(hash), []byte(password))
	} else {
		// An unknown username takes as long as a wrong password of a list user.
		_ = bcrypt.CompareHashAndPassword(b.dummyHash(reference), []byte(password))
		err = bcrypt.ErrMismatchedHashAndPassword
	}
	<-b.slots
	if err != nil {
		b.recordFailure(key, addressKey, hasAddress, userKey, found, now)
		return nil
	}
	b.remember(b.verified, key, now, now.Add(basicCacheTTL))
	return &Identity{Method: MethodBasic, Sub: username, List: list.ID}
}

// userCounterKey is the counter of a username in the list, known or not.
func userCounterKey(listID, username string) [32]byte {
	return sha256.Sum256([]byte(listID + "\x00" + username))
}

// failureAddressKey is the counter of the client address in the list: an IPv4 address as is, an IPv6 one by its /64.
func failureAddressKey(listID string, client netip.Addr) ([32]byte, bool) {
	if !client.IsValid() {
		return [32]byte{}, false
	}
	client = client.Unmap()
	address := client.String()
	if client.Is6() {
		if prefix, err := client.Prefix(64); err == nil {
			address = prefix.String()
		}
	}
	return sha256.Sum256([]byte(listID + "\x00" + address)), true
}

func (b *basicVerifier) overLimit(addressKey [32]byte, hasAddress bool, userKey [32]byte, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return (hasAddress && b.byAddress.over(addressKey, now)) || b.byUser.over(userKey, now)
}

func (b *basicVerifier) recordFailure(key, addressKey [32]byte, hasAddress bool, userKey [32]byte, knownUser bool, now time.Time) {
	b.remember(b.rejected, key, now, now.Add(basicRejectedTTL))
	b.mu.Lock()
	defer b.mu.Unlock()
	if hasAddress {
		b.byAddress.add(addressKey, now, false)
	}
	b.byUser.add(userKey, now, knownUser)
}

// acquire takes a comparison slot: at once, or after a bounded wait behind a bounded number of others.
func (b *basicVerifier) acquire() bool {
	select {
	case b.slots <- struct{}{}:
		return true
	default:
	}
	if b.waiting.Add(1) > b.maxWait {
		b.waiting.Add(-1)
		return false
	}
	defer b.waiting.Add(-1)
	timer := time.NewTimer(b.slotWait)
	defer timer.Stop()
	select {
	case b.slots <- struct{}{}:
		return true
	case <-timer.C:
		return false
	}
}

// dummyHash is a hash of a random password with the cost of the reference hash (one of the list's), made once per cost.
func (b *basicVerifier) dummyHash(reference string) []byte {
	cost, err := bcrypt.Cost([]byte(reference))
	if err != nil {
		cost = bcrypt.DefaultCost
	}
	cost = min(max(cost, bcrypt.MinCost), basicMaxDummyCost)
	b.dummyMu.Lock()
	defer b.dummyMu.Unlock()
	if hash, ok := b.dummies[cost]; ok {
		return hash
	}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	hash, err := bcrypt.GenerateFromPassword(secret, cost)
	if err != nil {
		return nil
	}
	b.dummies[cost] = hash
	return hash
}

func (b *basicVerifier) cached(entries map[[32]byte]time.Time, key [32]byte, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	expires, ok := entries[key]
	if ok && now.After(expires) {
		delete(entries, key)
		return false
	}
	return ok
}

func (b *basicVerifier) remember(entries map[[32]byte]time.Time, key [32]byte, now, expires time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(entries) >= basicCacheEntries {
		for entry, until := range entries {
			if now.After(until) {
				delete(entries, entry)
			}
		}
		// Still full: start over rather than grow.
		if len(entries) >= basicCacheEntries {
			clear(entries)
		}
	}
	entries[key] = expires
}

// failureCounter counts failures per key in a window that starts at the key's first failure.
type failureCounter struct {
	limit    int
	window   time.Duration
	capacity int
	entries  map[[32]byte]*failureEntry
}

type failureEntry struct {
	count int
	until time.Time
	// keep: the counter of a list user, never evicted to make room (the users of the lists bound how many there are).
	keep bool
}

func newFailureCounter(limit int, window time.Duration, capacity int) failureCounter {
	return failureCounter{limit: limit, window: window, capacity: capacity, entries: make(map[[32]byte]*failureEntry)}
}

func (c *failureCounter) over(key [32]byte, now time.Time) bool {
	entry, ok := c.entries[key]
	if !ok {
		return false
	}
	if !now.Before(entry.until) {
		delete(c.entries, key)
		return false
	}
	return entry.count >= c.limit
}

func (c *failureCounter) add(key [32]byte, now time.Time, keep bool) {
	if entry, ok := c.entries[key]; ok && now.Before(entry.until) {
		entry.count++
		entry.keep = entry.keep || keep
		return
	}
	if len(c.entries) >= c.capacity && !c.makeRoom(now) {
		return
	}
	c.entries[key] = &failureEntry{count: 1, until: now.Add(c.window), keep: keep}
}

// makeRoom drops the expired counters, else one that is not kept; false when every counter is kept.
func (c *failureCounter) makeRoom(now time.Time) bool {
	for key, entry := range c.entries {
		if !now.Before(entry.until) {
			delete(c.entries, key)
		}
	}
	if len(c.entries) < c.capacity {
		return true
	}
	for key, entry := range c.entries {
		if !entry.keep {
			delete(c.entries, key)
			return true
		}
	}
	return false
}
