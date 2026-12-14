import { useState } from "react";
import { toast } from "sonner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toastApiError } from "@/lib/api-error-toast";
import { api } from "@/services/api";
import type { DashboardRelayInstance, RelayTrustClass } from "@/types";

/**
 * Who runs a relay. Workload endpoints are never placed on a third-party relay. Every relay is
 * own until an admin says otherwise; the local relay is always own.
 */
export function RelayTrustClassSelect({
  instance,
  canEdit,
  onChanged,
}: {
  instance: DashboardRelayInstance;
  canEdit: boolean;
  onChanged: (instance: DashboardRelayInstance) => void;
}) {
  const [saving, setSaving] = useState(false);
  const value: RelayTrustClass = instance.trustClass ?? "own";
  // Older backends do not report the class and cannot change it.
  const editable = canEdit && instance.kind !== "local" && instance.trustClass !== undefined;

  const change = async (next: RelayTrustClass) => {
    if (next === value) return;
    setSaving(true);
    try {
      onChanged(await api.setRelayTrustClass(instance.id, next));
      toast.success(next === "own" ? "Relay marked as own" : "Workloads will move off this relay");
    } catch (error) {
      toastApiError(error, "Failed to change who runs this relay");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Select
      value={value}
      onValueChange={(next) => void change(next as RelayTrustClass)}
      disabled={!editable || saving}
    >
      <SelectTrigger className="text-sm" aria-label={`Who runs ${instance.displayName}`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="own">Own</SelectItem>
        <SelectItem value="third_party">Third party</SelectItem>
      </SelectContent>
    </Select>
  );
}
