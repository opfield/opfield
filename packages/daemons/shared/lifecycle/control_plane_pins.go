package lifecycle

import (
	"slices"

	"github.com/opfield/opfield/daemon-shared/auth"
	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
)

// ControlPlanePinsCapability marks a daemon that pins the identity of
// Opfield's gRPC listener (SetControlPlanePinsCommand). Opfield sends the set
// at enrollment and after every registration.
//
// A daemon enrolled by an Opfield that sent no set holds none and verifies the
// control session by its System CA and the dialed name only. The first set
// over such a session is taken when the certificate the session presents is
// in it. From then on control sessions, lanes to the relay at the Opfield
// address and the probe of an address Opfield moves to accept only a pinned
// identity, and only a session presenting one replaces the set.
const ControlPlanePinsCapability = "control_plane_pins_v1"

func (d *DaemonBase) controlPlaneTLS() *auth.TLSManager {
	if d.connector != nil && d.connector.TLSMgr != nil {
		return d.connector.TLSMgr
	}
	if d.cfg == nil {
		return nil
	}
	return auth.NewTLSManager(d.cfg.TLS.CACert, d.cfg.TLS.ClientCert, d.cfg.TLS.ClientKey)
}

// sessionPinned reports whether the control session whose server presented
// sessionIdentity is one this daemon pinned.
func (d *DaemonBase) sessionPinned(sessionIdentity string) bool {
	tlsMgr := d.controlPlaneTLS()
	if tlsMgr == nil || sessionIdentity == "" {
		return false
	}
	pins, err := tlsMgr.ControlPlanePins()
	return err == nil && slices.Contains(pins, sessionIdentity)
}

// saveEnrollmentControlPlanePins keeps the set the enrollment answer carried:
// that answer came over the connection the enrollment command pinned.
func (d *DaemonBase) saveEnrollmentControlPlanePins(resp *pb.EnrollResponse) {
	values := resp.GetControlPlaneSpkiSha256()
	if len(values) == 0 {
		return
	}
	tlsMgr := d.controlPlaneTLS()
	if tlsMgr == nil {
		return
	}
	if err := tlsMgr.SaveControlPlanePins(values); err != nil {
		// The daemon takes the set over its first control session instead.
		d.logger.Warn("could not keep the Opfield identities from the enrollment", "error", err)
	}
}

// handleSetControlPlanePins takes the identities of Opfield's gRPC listener
// sent over the control session whose server presented sessionIdentity.
func (d *DaemonBase) handleSetControlPlanePins(cmd *pb.OpfieldCommand, sessionIdentity string) *pb.CommandResult {
	result := &pb.CommandResult{CommandId: cmd.GetCommandId(), Success: true}
	refuse := func(reason string) *pb.CommandResult {
		result.Success = false
		result.Error = reason
		d.logger.Warn("refused Opfield identities", "reason", reason)
		return result
	}
	tlsMgr := d.controlPlaneTLS()
	if tlsMgr == nil {
		return refuse("daemon is not connected to Opfield yet")
	}
	pins, err := auth.NormalizeControlPlanePins(cmd.GetSetControlPlanePins().GetSpkiSha256())
	if err != nil {
		return refuse(err.Error())
	}
	if sessionIdentity == "" {
		return refuse("the control session presented no certificate to check the identities against")
	}
	if !slices.Contains(pins, sessionIdentity) {
		return refuse("the identities do not include the certificate this control session presents")
	}
	held, err := tlsMgr.ControlPlanePins()
	if err != nil {
		return refuse(err.Error())
	}
	if len(held) > 0 && !slices.Contains(held, sessionIdentity) {
		return refuse("this control session does not present an identity the node pinned")
	}
	if slices.Equal(held, pins) {
		result.Detail = "Opfield identities unchanged"
		return result
	}
	if err := tlsMgr.SaveControlPlanePins(pins); err != nil {
		return refuse("could not save the Opfield identities: " + err.Error())
	}
	if len(held) == 0 {
		d.logger.Info("pinned the identity of Opfield's gRPC listener", "identities", len(pins))
	} else {
		d.logger.Info("Opfield replaced the identities of its gRPC listener", "identities", len(pins))
	}
	result.Detail = "Opfield identities saved"
	return result
}
