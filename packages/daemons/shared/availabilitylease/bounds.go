package availabilitylease

import (
	"strconv"
	"strings"

	pb "github.com/opfield/opfield/daemon-shared/relayv1"
)

// maxBallotJump bounds how far a ballot may go above the highest round a
// node knows of a key. Honest rounds grow by one per round (a renewal every
// RenewInterval: 2^32 rounds take centuries), so a larger jump is a forged
// ballot. Acceptors refuse such a ballot and proposers do not adopt such a
// round from a status or a NACK, so no member can push a key's rounds to the
// top of the range, where no acceptor would accept them.
const maxBallotJump = 1 << 32

// roundFarAbove reports a round more than maxBallotJump above known.
func roundFarAbove(round, known uint64) bool {
	return round > known && round-known > maxBallotJump
}

// farAbove reports a ballot more than maxBallotJump rounds above every round
// this acceptor knows of the key: its promise and its commit.
func (ak *acceptorKey) farAbove(ballot Ballot) bool {
	return roundFarAbove(ballot.Round, max(ak.promised().Round, ak.commitBallot.Round))
}

// dropFarReleases forgets releases recorded far above every round the
// acceptor knows of the key. Only a proposer whose rounds were pushed out of
// range releases such a ballot; kept, the record would refuse that proposer
// for good and name the out-of-range ballot in every RELEASED NACK.
func (ak *acceptorKey) dropFarReleases() {
	for id, released := range ak.rec.Released {
		if ak.farAbove(released) {
			delete(ak.rec.Released, id)
		}
	}
}

// nackOutOfRange refuses a ballot far above what this acceptor knows. The
// NACK names no specific reason (older proposers count any NACK of their
// round as a refusal) and carries this acceptor's own promise, so the
// proposer learns of the refusal at once instead of waiting out its round.
func (n *Node) nackOutOfRange(to string, key Key, ballot Ballot, ak *acceptorKey) {
	n.nack(to, key, ballot, pb.LeaseNackReason_LEASE_NACK_REASON_UNSPECIFIED, "", ak)
}

// knownRound is the highest round this proposer has issued or learned.
func (pk *proposerKey) knownRound() uint64 {
	return max(pk.maxRound, pk.lastIssued.Round, pk.commitBallot.Round)
}

// dedupKey scopes a batch's message id to its authenticated sender, so one
// member cannot use up the ids another peer sends next.
func dedupKey(sender, messageID string) string { return sender + "\x00" + messageID }

// foreignMessageID reports a message id in the form this package issues,
// "<sender>/<incarnation>/<sequence>", that names another sender or another
// incarnation than the batch's authenticated ones. Ids in any other form
// carry no such claim.
func foreignMessageID(messageID, sender string, incarnation uint64) bool {
	seqAt := strings.LastIndexByte(messageID, '/')
	if seqAt <= 0 {
		return false
	}
	incAt := strings.LastIndexByte(messageID[:seqAt], '/')
	if incAt <= 0 {
		return false
	}
	claimed, err := strconv.ParseUint(messageID[incAt+1:seqAt], 10, 64)
	if err != nil {
		return false
	}
	if _, err := strconv.ParseUint(messageID[seqAt+1:], 10, 64); err != nil {
		return false
	}
	return messageID[:incAt] != sender || claimed != incarnation
}
