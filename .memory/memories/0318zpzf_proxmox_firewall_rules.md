---
{
  "id": "0318zpzf",
  "file_name": "0318zpzf_proxmox_firewall_rules",
  "tags": [
    "drift",
    "firewall",
    "hosting",
    "proxmox"
  ],
  "layer": "deep",
  "ref": null,
  "source": "model_inferred",
  "confidence": 0.99,
  "importance": 0.93,
  "created_at": 1796125076578,
  "updated_at": 1796147174319
}
---
Proxmox node firewall (providers/proxmox-firewall.ts): `GET /cluster/firewall/groups` and every group's rule list carry `digest` of the whole `cluster.fw`, which changes on any group write in the cluster (another VM's apply, group pruning, legacy-comment migration). Keeping it in a VM's compare-before-write fingerprint made saves fail with "Provider firewall changed before applying" without any change to that VM, so the fingerprint strips `digest` and covers only owned groups the VM's own binding references (VM-level digests are per-VM and fine). Proxmox evaluates a direction's rules in group order, first match wins, so `compile()` keeps config order; only DigitalOcean sorts deny before allow. When the worker rejects for drift it stores the fresh observation, so the user can re-save at once. A policy change stages a new `gwfw…` group and switches the binding in one write; earlier owned groups (never the one the VM is bound to) are pruned (`pruneGroups`) after a confirmed switch, hourly, and on VM delete, only after scanning cluster, every host and every VM/CT firewall (clones/restores copy the binding). Needs VM.Audit on /vms (checked up front, because /cluster/resources silently hides VMs the token cannot see) and Sys.Audit on every host (a 403 on /nodes/<host>/firewall/rules keeps every group). Pool-scoped tokens, including the stand e2e token and the owner's own connectors, have neither, so groups are kept and the Firewall tab says why until the owner grants PVEAuditor on /vms and /nodes. `deleteGroup` (rules one by one with digest, then the group) verified on real Proxmox 2026-12-01 (v2.13.6-rc.2).
