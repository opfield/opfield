import type {
  AppActivityPage,
  AppAllowedNodes,
  AppDetail,
  AppEnvironmentDetail,
  AppEnvironmentUpdateInput,
  AppIncident,
  AppIncidentKind,
  AppIncidentPreview,
  AppMaintenanceAccessCode,
  AppMember,
  AppOverview,
  AppOverviewRange,
  AppPlaceInput,
  AppPlaceResult,
  AppPromotion,
  AppPromotionPreview,
  AppSecretsPatch,
  AppSummary,
  AppUpdateInput,
  AppVariables,
  AppWorkloadTask,
  DatabaseConnection,
  Domain,
  LoggingEnvironment,
  ObjectStorageConnection,
  PageProject,
  PaginatedResponse,
  ProxyHost,
  ResourceFolder,
  ResourceFolderTreeNode,
  SSLCertificate,
} from "@/types";
import type { ApiClientBaseConstructor } from "./api-mixins";

const seg = (value: string) => encodeURIComponent(value);

/** Upper bound of pages read for one app tab list (each page is the endpoint's maximum page size). */
const MAX_MEMBER_PAGES = 50;

/** Cache keys of the Apps pages (invalidated by every `/apps` mutation). */
export const APPS_LIST_CACHE_KEY = "apps:list";
export const appDetailCacheKey = (idOrSlug: string) => `apps:detail:${idOrSlug}`;

export function withAppsApi<TBase extends ApiClientBaseConstructor>(Base: TBase) {
  return class AppsApiClient extends Base {
    // ── Apps ───────────────────────────────────────────────────────

    async listApps(): Promise<AppSummary[]> {
      return this.unwrapData(this.request<{ data: AppSummary[] }>("/apps"));
    }

    async createApp(data: {
      name: string;
      description?: string;
      folderId?: string | null;
    }): Promise<AppDetail> {
      return this.unwrapData(
        this.request<{ data: AppDetail }>("/apps", { method: "POST", body: JSON.stringify(data) })
      );
    }

    // ── Folders of the Apps list ───────────────────────────────────

    async listAppFolders(): Promise<ResourceFolderTreeNode[]> {
      return this.unwrapData(this.request<{ data: ResourceFolderTreeNode[] }>("/apps/folders"));
    }

    async createAppFolder(data: { name: string; parentId?: string }): Promise<ResourceFolder> {
      return this.unwrapData(
        this.request<{ data: ResourceFolder }>("/apps/folders", {
          method: "POST",
          body: JSON.stringify(data),
        })
      );
    }

    async updateAppFolder(id: string, data: { name: string }): Promise<ResourceFolder> {
      return this.unwrapData(
        this.request<{ data: ResourceFolder }>(`/apps/folders/${seg(id)}`, {
          method: "PUT",
          body: JSON.stringify(data),
        })
      );
    }

    async deleteAppFolder(id: string): Promise<void> {
      await this.request(`/apps/folders/${seg(id)}`, { method: "DELETE" });
    }

    async reorderAppFolders(items: { id: string; sortOrder: number }[]): Promise<void> {
      await this.request("/apps/folders/reorder", {
        method: "PUT",
        body: JSON.stringify({ items }),
      });
    }

    async moveAppsToFolder(ids: string[], folderId: string | null): Promise<void> {
      await this.request("/apps/folders/move-apps", {
        method: "POST",
        body: JSON.stringify({ ids, folderId }),
      });
    }

    async reorderApps(items: { id: string; sortOrder: number }[]): Promise<void> {
      await this.request("/apps/folders/reorder-apps", {
        method: "PUT",
        body: JSON.stringify({ items }),
      });
    }

    async getApp(idOrSlug: string): Promise<AppDetail> {
      return this.unwrapData(this.request<{ data: AppDetail }>(`/apps/${seg(idOrSlug)}`));
    }

    async getAppRouteContext(idOrSlug: string): Promise<AppDetail> {
      return this.unwrapData(
        this.requestRouteContext<{ data: AppDetail }>(`/apps/${seg(idOrSlug)}`)
      );
    }

    async updateApp(id: string, data: AppUpdateInput): Promise<AppDetail> {
      return this.unwrapData(
        this.request<{ data: AppDetail }>(`/apps/${seg(id)}`, {
          method: "PATCH",
          body: JSON.stringify(data),
        })
      );
    }

    /** Upload a cropped logo blob, or remove the logo with null. */
    async updateAppLogo(id: string, logo: Blob | null): Promise<AppDetail> {
      if (!logo) {
        return this.unwrapData(
          this.request<{ data: AppDetail }>(`/apps/${seg(id)}/logo`, { method: "DELETE" })
        );
      }
      const body = new FormData();
      body.append(
        "logo",
        logo,
        `logo.${logo.type === "image/png" ? "png" : logo.type === "image/jpeg" ? "jpg" : "webp"}`
      );
      return this.unwrapData(
        this.request<{ data: AppDetail }>(`/apps/${seg(id)}/logo`, { method: "PUT", body })
      );
    }

    async deleteApp(id: string): Promise<void> {
      await this.request<unknown>(`/apps/${seg(id)}`, { method: "DELETE" });
    }

    // ── Environments ───────────────────────────────────────────────

    async createAppEnvironment(
      appId: string,
      data: { name: string }
    ): Promise<AppEnvironmentDetail> {
      return this.unwrapData(
        this.request<{ data: AppEnvironmentDetail }>(`/apps/${seg(appId)}/environments`, {
          method: "POST",
          body: JSON.stringify(data),
        })
      );
    }

    async updateAppEnvironment(
      appId: string,
      envId: string,
      data: AppEnvironmentUpdateInput
    ): Promise<AppEnvironmentDetail> {
      return this.unwrapData(
        this.request<{ data: AppEnvironmentDetail }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}`,
          { method: "PATCH", body: JSON.stringify(data) }
        )
      );
    }

    async deleteAppEnvironment(appId: string, envId: string): Promise<void> {
      await this.request<unknown>(`/apps/${seg(appId)}/environments/${seg(envId)}`, {
        method: "DELETE",
      });
    }

    // ── Members ────────────────────────────────────────────────────

    async listAppMembers(appId: string, environmentId?: string): Promise<AppMember[]> {
      const query = environmentId ? `?environmentId=${seg(environmentId)}` : "";
      return this.unwrapData(
        this.request<{ data: AppMember[] }>(`/apps/${seg(appId)}/members${query}`)
      );
    }

    /** Import / move into an app environment, or take out of apps (`target: null`). */
    async placeAppMembers(data: AppPlaceInput): Promise<AppPlaceResult> {
      return this.unwrapData(
        this.request<{ data: AppPlaceResult }>("/apps/members/place", {
          method: "POST",
          body: JSON.stringify(data),
        })
      );
    }

    // ── Variables and secrets ──────────────────────────────────────

    async getAppVariables(appId: string, envId: string): Promise<AppVariables> {
      return this.unwrapData(
        this.request<{ data: AppVariables }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/variables`
        )
      );
    }

    /** A recreate task of a container of the environment (apps:env:manage, no docker:containers:view). */
    async getAppWorkloadTask(
      appId: string,
      envId: string,
      taskId: string
    ): Promise<AppWorkloadTask> {
      return this.unwrapData(
        this.request<{ data: AppWorkloadTask }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/workload-tasks/${seg(taskId)}`
        )
      );
    }

    async setAppVariables(
      appId: string,
      envId: string,
      variables: Array<{ key: string; value: string }>
    ): Promise<AppVariables> {
      return this.unwrapData(
        this.request<{ data: AppVariables }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/variables`,
          { method: "PUT", body: JSON.stringify({ variables }) }
        )
      );
    }

    async patchAppSecrets(
      appId: string,
      envId: string,
      patch: AppSecretsPatch
    ): Promise<AppVariables> {
      return this.unwrapData(
        this.request<{ data: AppVariables }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/secrets`,
          { method: "PATCH", body: JSON.stringify(patch) }
        )
      );
    }

    // ── Allowed nodes ──────────────────────────────────────────────

    async listAppAllowedNodes(appId: string, envId: string): Promise<AppAllowedNodes> {
      return this.unwrapData(
        this.request<{ data: AppAllowedNodes }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/nodes`
        )
      );
    }

    async allowAppNode(appId: string, envId: string, nodeId: string): Promise<AppAllowedNodes> {
      return this.unwrapData(
        this.request<{ data: AppAllowedNodes }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/nodes`,
          { method: "POST", body: JSON.stringify({ nodeId }) }
        )
      );
    }

    async removeAppNode(appId: string, envId: string, nodeId: string): Promise<AppAllowedNodes> {
      return this.unwrapData(
        this.request<{ data: AppAllowedNodes }>(
          `/apps/${seg(appId)}/environments/${seg(envId)}/nodes`,
          { method: "DELETE", body: JSON.stringify({ nodeId }) }
        )
      );
    }

    // ── Member rows for the app tabs (normal list endpoints, `appId` filter) ──

    /** Every row of a list endpoint the server narrows to one app's members (`appId`), page by page. */
    async listAllAppMembers<T>(path: string, appId: string, limit: number): Promise<T[]> {
      const rows: T[] = [];
      for (let page = 1; page <= MAX_MEMBER_PAGES; page += 1) {
        const response = await this.request<PaginatedResponse<T>>(
          `${path}?appId=${seg(appId)}&limit=${limit}&page=${page}`
        );
        rows.push(...response.data);
        if (page >= (response.pagination?.totalPages ?? 1) || response.data.length < limit) break;
      }
      return rows;
    }

    async listAppRoutes(appId: string): Promise<ProxyHost[]> {
      return this.listAllAppMembers<ProxyHost>("/proxy-hosts", appId, 100);
    }

    async listAppDatabases(appId: string): Promise<DatabaseConnection[]> {
      return this.listAllAppMembers<DatabaseConnection>("/databases", appId, 200);
    }

    async listAppStorage(appId: string): Promise<ObjectStorageConnection[]> {
      return this.listAllAppMembers<ObjectStorageConnection>("/object-storage", appId, 200);
    }

    async listAppPages(appId: string): Promise<PageProject[]> {
      return this.listAllAppMembers<PageProject>("/pages", appId, 100);
    }

    async listAppDomains(appId: string): Promise<Domain[]> {
      return this.listAllAppMembers<Domain>("/domains", appId, 200);
    }

    async listAppCertificates(appId: string): Promise<SSLCertificate[]> {
      return this.listAllAppMembers<SSLCertificate>("/ssl-certificates", appId, 100);
    }

    /** The logging environment list is not paginated. */
    async listAppLoggingEnvironments(appId: string): Promise<LoggingEnvironment[]> {
      return this.unwrapData(
        this.request<{ data: LoggingEnvironment[] }>(`/logging/environments?appId=${seg(appId)}`)
      );
    }

    // ── Maintenance access code, overview, activity ────────────────

    async createAppMaintenanceAccessCode(
      appId: string,
      environmentId?: string
    ): Promise<AppMaintenanceAccessCode> {
      return this.unwrapData(
        this.request<{ data: AppMaintenanceAccessCode }>(
          `/apps/${seg(appId)}/maintenance-access-code`,
          { method: "POST", body: JSON.stringify(environmentId ? { environmentId } : {}) }
        )
      );
    }

    async getAppOverview(appId: string, range: AppOverviewRange = "1h"): Promise<AppOverview> {
      return this.unwrapData(
        this.request<{ data: AppOverview }>(`/apps/${seg(appId)}/overview?range=${range}`)
      );
    }

    async getAppActivity(
      appId: string,
      params?: { page?: number; limit?: number; environmentId?: string }
    ): Promise<AppActivityPage> {
      const query = new URLSearchParams();
      if (params?.page) query.set("page", String(params.page));
      if (params?.limit) query.set("limit", String(params.limit));
      if (params?.environmentId) query.set("environmentId", params.environmentId);
      return this.request<AppActivityPage>(
        `/apps/${seg(appId)}/activity${query.size ? `?${query}` : ""}`
      );
    }

    // ── Shutdown, kill switch ──────────────────────────────────────
    // `environmentIds: null` acts on every environment (apps:operate on the app).

    async previewAppIncident<K extends AppIncidentKind>(
      appId: string,
      kind: K,
      environmentIds: string[] | null
    ): Promise<AppIncidentPreview<K>> {
      const query = new URLSearchParams({ kind });
      if (environmentIds?.length) query.set("environmentIds", environmentIds.join(","));
      return this.unwrapData(
        this.request<{ data: AppIncidentPreview<K> }>(
          `/apps/${seg(appId)}/incidents/preview?${query}`
        )
      );
    }

    async listAppIncidents(appId: string): Promise<AppIncident[]> {
      return this.unwrapData(
        this.request<{ data: AppIncident[] }>(`/apps/${seg(appId)}/incidents`)
      );
    }

    async shutdownApp(appId: string, environmentIds: string[] | null): Promise<AppIncident[]> {
      return this.unwrapData(
        this.request<{ data: AppIncident[] }>(`/apps/${seg(appId)}/shutdown`, {
          method: "POST",
          body: JSON.stringify({ environmentIds }),
        })
      );
    }

    async startApp(appId: string, environmentIds: string[] | null): Promise<AppIncident[]> {
      return this.unwrapData(
        this.request<{ data: AppIncident[] }>(`/apps/${seg(appId)}/start`, {
          method: "POST",
          body: JSON.stringify({ environmentIds }),
        })
      );
    }

    async isolateApp(
      appId: string,
      environmentIds: string[] | null,
      confirmName: string
    ): Promise<AppIncident[]> {
      return this.unwrapData(
        this.request<{ data: AppIncident[] }>(`/apps/${seg(appId)}/isolation`, {
          method: "POST",
          body: JSON.stringify({ environmentIds, confirmName }),
        })
      );
    }

    async releaseAppIsolation(
      appId: string,
      environmentIds: string[] | null
    ): Promise<AppIncident[]> {
      return this.unwrapData(
        this.request<{ data: AppIncident[] }>(`/apps/${seg(appId)}/isolation`, {
          method: "DELETE",
          body: JSON.stringify({ environmentIds }),
        })
      );
    }

    // ── Promote ────────────────────────────────────────────────────

    async previewAppPromotion(
      appId: string,
      sourceEnvironmentId: string,
      targetEnvironmentId: string
    ): Promise<AppPromotionPreview> {
      return this.unwrapData(
        this.request<{ data: AppPromotionPreview }>(`/apps/${seg(appId)}/promotions/preview`, {
          method: "POST",
          body: JSON.stringify({ sourceEnvironmentId, targetEnvironmentId }),
        })
      );
    }

    async promoteApp(
      appId: string,
      data: {
        sourceEnvironmentId: string;
        targetEnvironmentId: string;
        items: string[];
        previewDigest: string;
      }
    ): Promise<AppPromotion> {
      return this.unwrapData(
        this.request<{ data: AppPromotion }>(`/apps/${seg(appId)}/promotions`, {
          method: "POST",
          body: JSON.stringify(data),
        })
      );
    }

    async getAppPromotion(appId: string, promotionId: string): Promise<AppPromotion> {
      return this.unwrapData(
        this.request<{ data: AppPromotion }>(`/apps/${seg(appId)}/promotions/${seg(promotionId)}`)
      );
    }

    async listAppPromotions(appId: string, environmentId?: string): Promise<AppPromotion[]> {
      const query = environmentId ? `?environmentId=${seg(environmentId)}` : "";
      return this.unwrapData(
        this.request<{ data: AppPromotion[] }>(`/apps/${seg(appId)}/promotions${query}`)
      );
    }
  };
}
