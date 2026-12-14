package access

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

func basicList(t *testing.T, cost int, users ...string) *List {
	t.Helper()
	list := &List{ID: testBasicID, SignInMethods: []string{MethodBasic}, users: map[string]string{}}
	for _, user := range users {
		hash, err := bcrypt.GenerateFromPassword([]byte(user+"-pass"), cost)
		if err != nil {
			t.Fatal(err)
		}
		list.users[user] = string(hash)
	}
	return list
}

func basicRequest(username, password string) *http.Request {
	r := httptest.NewRequest(http.MethodGet, "http://access/check", nil)
	r.SetBasicAuth(username, password)
	return r
}

func addr(value string) netip.Addr { return netip.MustParseAddr(value) }

func medianDuration(values []time.Duration) time.Duration {
	sorted := slices.Clone(values)
	slices.Sort(sorted)
	return sorted[len(sorted)/2]
}

func TestBasicUnknownUserTakesAsLongAsAWrongPassword(t *testing.T) {
	list := basicList(t, 8, "lena")
	verifier := newBasicVerifier()
	// The hash unknown usernames are compared against is made on first use.
	verifier.identity(list, addr("198.51.100.1"), basicRequest("nobody", "warm-up"), testNow)

	const rounds = 7
	var known, unknown []time.Duration
	for round := range rounds {
		client := addr(fmt.Sprintf("203.0.113.%d", round+1))
		started := time.Now()
		if verifier.identity(list, client, basicRequest("lena", fmt.Sprintf("wrong-%d", round)), testNow) != nil {
			t.Fatal("a wrong password let a user in")
		}
		known = append(known, time.Since(started))
		started = time.Now()
		if verifier.identity(list, client, basicRequest(fmt.Sprintf("ghost-%d", round), "wrong"), testNow) != nil {
			t.Fatal("an unknown username got in")
		}
		unknown = append(unknown, time.Since(started))
	}
	knownMedian, unknownMedian := medianDuration(known), medianDuration(unknown)
	ratio := float64(unknownMedian) / float64(knownMedian)
	if ratio < 0.5 || ratio > 2 {
		t.Fatalf("unknown username took %v, a wrong password %v (ratio %.2f, want 0.5..2)", unknownMedian, knownMedian, ratio)
	}
}

func TestBasicRefusesAnAddressOverItsFailureLimit(t *testing.T) {
	list := basicList(t, bcrypt.MinCost, "lena")
	verifier := newBasicVerifier()
	verifier.byAddress = newFailureCounter(3, time.Minute, 100)
	client := addr("203.0.113.9")
	for attempt := range 3 {
		verifier.identity(list, client, basicRequest("lena", fmt.Sprintf("wrong-%d", attempt)), testNow)
	}
	if verifier.identity(list, client, basicRequest("lena", "lena-pass"), testNow) != nil {
		t.Fatal("an address over its failure limit was let in")
	}
	// The same /64 is the same client; another address and the next window are not affected.
	for attempt := range 3 {
		verifier.identity(list, addr("2001:db8:1:2::1"), basicRequest("lena", fmt.Sprintf("v6-%d", attempt)), testNow)
	}
	if verifier.identity(list, addr("2001:db8:1:2:ffff::9"), basicRequest("lena", "lena-pass"), testNow) != nil {
		t.Fatal("an IPv6 /64 over its failure limit was let in")
	}
	if verifier.identity(list, addr("198.51.100.20"), basicRequest("lena", "lena-pass"), testNow) == nil {
		t.Fatal("another address was refused")
	}
	if verifier.identity(list, client, basicRequest("lena", "lena-pass"), testNow.Add(time.Minute)) == nil {
		t.Fatal("the address was still refused after its window")
	}
}

func TestBasicRefusesAUsernameOverItsFailureLimitFromAnyAddress(t *testing.T) {
	list := basicList(t, bcrypt.MinCost, "lena", "omar")
	verifier := newBasicVerifier()
	verifier.byUser = newFailureCounter(3, time.Minute, 100)
	for attempt := range 3 {
		verifier.identity(list, addr(fmt.Sprintf("203.0.113.%d", attempt+1)), basicRequest("lena", fmt.Sprintf("wrong-%d", attempt)), testNow)
	}
	if verifier.identity(list, addr("198.51.100.7"), basicRequest("lena", "lena-pass"), testNow) != nil {
		t.Fatal("a username over its failure limit was let in")
	}
	if verifier.identity(list, addr("198.51.100.7"), basicRequest("omar", "omar-pass"), testNow) == nil {
		t.Fatal("another user of the list was refused")
	}
	// An unknown username is counted and refused the same way, so a refusal tells nothing about the username.
	for attempt := range 3 {
		verifier.identity(list, addr(fmt.Sprintf("192.0.2.%d", attempt+1)), basicRequest("ghost", fmt.Sprintf("x-%d", attempt)), testNow)
	}
	if !verifier.overLimit([32]byte{}, false, userCounterKey(list.ID, "ghost"), testNow) {
		t.Fatal("an unknown username over the failure limit is not refused")
	}
}

func TestBasicKeepsVerifiedCredentialsWorkingOverTheLimit(t *testing.T) {
	list := basicList(t, bcrypt.MinCost, "lena")
	verifier := newBasicVerifier()
	verifier.byUser = newFailureCounter(2, time.Minute, 100)
	client := addr("203.0.113.9")
	if verifier.identity(list, client, basicRequest("lena", "lena-pass"), testNow) == nil {
		t.Fatal("right credentials refused")
	}
	for attempt := range 2 {
		verifier.identity(list, addr("198.51.100.1"), basicRequest("lena", fmt.Sprintf("wrong-%d", attempt)), testNow)
	}
	if verifier.identity(list, client, basicRequest("lena", "lena-pass"), testNow) == nil {
		t.Fatal("credentials verified before the limit stopped working")
	}
}

func TestBasicCountsARepeatedWrongCredentialOnce(t *testing.T) {
	list := basicList(t, bcrypt.MinCost, "lena")
	verifier := newBasicVerifier()
	verifier.byAddress = newFailureCounter(2, time.Minute, 100)
	client := addr("203.0.113.9")
	for range 10 {
		verifier.identity(list, client, basicRequest("lena", "typo"), testNow)
	}
	if verifier.identity(list, client, basicRequest("lena", "lena-pass"), testNow) == nil {
		t.Fatal("one wrong password sent again was counted more than once")
	}
}

func TestBasicBoundsTheComparisonsWaitingForASlot(t *testing.T) {
	list := basicList(t, bcrypt.MinCost, "lena")
	verifier := newBasicVerifier()
	verifier.slots = make(chan struct{}, 1)
	verifier.slots <- struct{}{}
	verifier.maxWait = 0
	if verifier.identity(list, addr("203.0.113.9"), basicRequest("lena", "lena-pass"), testNow) != nil {
		t.Fatal("a comparison over the waiting bound ran")
	}
	verifier.maxWait = 1
	verifier.slotWait = 20 * time.Millisecond
	started := time.Now()
	if verifier.identity(list, addr("203.0.113.9"), basicRequest("lena", "lena-pass"), testNow) != nil {
		t.Fatal("a comparison ran without a free slot")
	}
	if waited := time.Since(started); waited < 20*time.Millisecond || waited > time.Second {
		t.Fatalf("waited %v for a slot", waited)
	}
	<-verifier.slots
	if verifier.identity(list, addr("203.0.113.9"), basicRequest("lena", "lena-pass"), testNow) == nil {
		t.Fatal("refused with a free slot")
	}
	// Refusals while busy are not failures.
	if verifier.overLimit([32]byte{}, false, userCounterKey(list.ID, "lena"), testNow) {
		t.Fatal("a busy refusal was counted")
	}
}

func TestBasicFailureCountersStayBounded(t *testing.T) {
	counter := newFailureCounter(3, time.Minute, 4)
	kept := userCounterKey(testBasicID, "lena")
	counter.add(kept, testNow, true)
	for index := range 20 {
		counter.add(userCounterKey(testBasicID, fmt.Sprintf("ghost-%d", index)), testNow, false)
	}
	if len(counter.entries) > 4 {
		t.Fatalf("%d counters, want at most 4", len(counter.entries))
	}
	if _, ok := counter.entries[kept]; !ok {
		t.Fatal("the counter of a list user was dropped to make room")
	}
}

func TestCheckAndChallengeCountOneWrongPasswordOnce(t *testing.T) {
	server, _, _ := testServer(t, true)
	server.basic.byAddress = newFailureCounter(2, time.Minute, 100)
	wrong := http.Header{"Authorization": {basicHeader("lena", "wrong")}}
	// nginx asks /check, and /challenge after its 401.
	if w := serve(server, accessRequest("/check", testBasicID, "203.0.113.9", wrong)); w.Code != http.StatusUnauthorized {
		t.Fatalf("check %d", w.Code)
	}
	if w := serve(server, accessRequest("/challenge", testBasicID, "203.0.113.9", wrong)); w.Code != http.StatusUnauthorized {
		t.Fatalf("challenge %d", w.Code)
	}
	right := http.Header{"Authorization": {basicHeader("lena", "s3cret")}}
	if w := serve(server, accessRequest("/check", testBasicID, "203.0.113.9", right)); w.Code != http.StatusOK {
		t.Fatalf("right password after one wrong one: %d", w.Code)
	}
	// Over the limit the address gets the basic challenge again; credentials verified before still work from it.
	for _, password := range []string{"wrong-2", "wrong-3"} {
		serve(server, accessRequest("/check", testBasicID, "198.51.100.4", http.Header{"Authorization": {basicHeader("lena", password)}}))
	}
	if w := serve(server, accessRequest("/check", testBasicID, "198.51.100.4", http.Header{"Authorization": {basicHeader("lena", "wrong-4")}})); w.Code != http.StatusUnauthorized {
		t.Fatalf("an address over its failure limit: %d", w.Code)
	}
	if w := serve(server, accessRequest("/check", testBasicID, "198.51.100.4", right)); w.Code != http.StatusOK {
		t.Fatalf("verified credentials from an address over its limit: %d", w.Code)
	}
}
