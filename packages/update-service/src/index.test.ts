import { describe, expect, it, vi } from "vitest";
import {
	LEGACY_APP_IMAGE_MANIFEST_ASSET,
	LEGACY_CORE_RELEASE_LINE,
	LEGACY_INSTALLER_CHECKSUMS_ASSET,
	LEGACY_UPDATE_NAMESPACE,
} from "../../backend/src/lib/legacy-compat.js";
import { handleRequest } from "./index.js";

const env = {
	GITHUB_OWNER: "opfield",
	GITHUB_OPFIELD_REPO: "opfield",
	GITHUB_INFERENCE_CORE_REPO: "opfield-inference",
	GITHUB_INFERENCE_CORE_TOKEN: "private-core-token",
} as Env;

function release(tag_name: string, prerelease = tag_name.includes("-rc.")) {
	return {
		tag_name,
		name: tag_name,
		body: "",
		html_url: `https://github.com/opfield/opfield/releases/tag/${tag_name}`,
		published_at: "2026-08-27T00:00:00Z",
		draft: false,
		prerelease,
		assets: [],
	};
}

// One GitHub page of release candidates newer than any stable release.
const releaseCandidatePage = Array.from({ length: 100 }, (_, index) =>
	release(`v2.11.0-rc.${100 - index}`),
);

function releasePage(releases: ReturnType<typeof release>[], next: boolean) {
	return Response.json(releases, {
		headers: next
			? {
					Link: '<https://api.github.com/repositories/1/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/releases?per_page=100&page=9>; rel="last"',
				}
			: {},
	});
}

describe("update facade", () => {
	it("serves health without contacting GitHub", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const response = await handleRequest(
			new Request("https://updates.thesqlabs.com/health"),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			ok: true,
			service: "opfield-updates",
			installerListManifest: true,
		});
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("normalizes public GitHub releases for Opfield clients", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json([
					{
						tag_name: "v2.9.11",
						name: "Opfield v2.9.11",
						body: "Release notes",
						html_url: "https://github.com/opfield/opfield/releases/tag/v2.9.11",
						published_at: "2026-08-27T00:00:00Z",
						draft: false,
						prerelease: false,
						assets: [],
					},
				]),
			)
			.mockResolvedValueOnce(
				Response.json([
					{
						tag_name: `v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
						name: `Inference Core v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
						body: "Core release notes",
						html_url: `https://github.com/opfield/inference-core/releases/tag/v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
						published_at: "2026-08-27T00:00:00Z",
						draft: false,
						prerelease: false,
						assets: [],
					},
				]),
			);
		const response = await handleRequest(
			new Request("https://updates.thesqlabs.com/opfield/releases"),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual([
			expect.objectContaining({
				tag_name: "v2.9.11",
				description: "Release notes",
			}),
			expect.objectContaining({
				tag_name: `v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
				description: "Core release notes",
			}),
		]);
		const opfieldHeaders = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
		const coreHeaders = new Headers(fetcher.mock.calls[1]?.[1]?.headers);
		expect(opfieldHeaders.get("Authorization")).toBe(
			"Bearer private-core-token",
		);
		expect(coreHeaders.get("Authorization")).toBe("Bearer private-core-token");
	});

	it.each([
		["v1.1.9", "v1.1.12", "patch"],
		["v1.1.12", "v1.2.0", "minor-baseline"],
		["v1.2.0", "v1.2.1", "patch"],
	])("stages Opfield updates from %s to %s", async (current, target, reason) => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([
					release("v1.1.12"),
					release("v1.2.0"),
					release("v1.2.1"),
					release("v2.0.0"),
				]),
			);
		const response = await handleRequest(
			new Request(
				`https://updates.thesqlabs.com/opfield/releases?component=opfield&current=${current}`,
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toMatchObject({
			component: "opfield",
			current,
			reason,
			target: { tag_name: target },
		});
	});

	it("keeps release candidates out of the stable channel", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([release("v1.1.10-rc.2"), release("v1.1.9")]),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.1.9",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(204);
	});

	it("offers the newest release candidate in the preview channel", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([
					release("v1.1.10-rc.1"),
					release("v1.1.10-rc.3"),
					release("v1.1.10-rc.2"),
				]),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.1.9&channel=preview",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			target: { tag_name: "v1.1.10-rc.3" },
		});
	});

	it("prefers the final stable release over its release candidates", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([release("v1.1.10-rc.3"), release("v1.1.10")]),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.1.10-rc.2&channel=preview",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			target: { tag_name: "v1.1.10" },
		});
	});

	it("offers the final stable release when an RC installation returns to stable", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(Response.json([release("v1.1.10")]));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.1.10-rc.2&channel=stable",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			target: { tag_name: "v1.1.10" },
		});
	});

	it("supports preview component tags with the RC segment before the suffix", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(Response.json([release("v1.2.0-rc.4-nginx")]));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=nginx-daemon&current=v1.1.9-nginx&channel=preview",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			target: { tag_name: "v1.2.0-rc.4-nginx" },
		});
	});

	it("serves the lease watchdog on its own release line", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([
					release("v1.1.12-docker"),
					release("v1.1.11-watchdog"),
					release("v1.1.10-watchdog"),
				]),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=lease-watchdog&current=v1.1.10",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "patch",
			target: { tag_name: "v1.1.11-watchdog" },
		});
	});

	it("pages past release candidates to the stable releases on the next page", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(releasePage(releaseCandidatePage, true))
			.mockResolvedValueOnce(
				releasePage([release("v2.10.1-relay"), release("v2.10.1")], false),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&channel=stable",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "latest",
			target: { tag_name: "v2.10.1" },
		});
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
			"https://api.github.com/repos/opfield/opfield/releases?per_page=100&page=1",
			"https://api.github.com/repos/opfield/opfield/releases?per_page=100&page=2",
		]);
	});

	it("reads until the installed version so a patch on an older page wins over the next minor", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				releasePage(
					[release("v2.11.0"), ...releaseCandidatePage.slice(1)],
					true,
				),
			)
			.mockResolvedValueOnce(
				releasePage([release("v2.10.1"), release("v2.10.0")], true),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v2.10.0&channel=stable",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "patch",
			target: { tag_name: "v2.10.1" },
		});
		// The second page reached v2.10.0, so the third page is never requested.
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("stops at the page limit when no release settles the search", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockImplementation(async () => releasePage(releaseCandidatePage, true));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v2.10.1&channel=stable",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(204);
		expect(fetcher).toHaveBeenCalledTimes(10);
	});

	it("fails instead of answering from a partial list when a later page fails", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(releasePage(releaseCandidatePage, true))
			.mockResolvedValueOnce(new Response(null, { status: 403 }));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&channel=stable",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(502);
	});

	it("lists stable Opfield releases from a later page", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(releasePage(releaseCandidatePage, true))
			.mockResolvedValueOnce(
				releasePage([release(`v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`)], false),
			)
			.mockResolvedValueOnce(releasePage([release("v2.10.1")], false));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?channel=stable",
			),
			env,
			fetcher,
		);
		const listed = (await response.json()) as { tag_name: string }[];
		expect(listed.map((entry) => entry.tag_name)).toEqual([
			"v2.10.1",
			`v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
		]);
	});

	it("rejects unknown update channels without contacting GitHub", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.1.9&channel=nightly",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({
			error: "invalid_channel",
		});
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("does not automatically cross a major version", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(Response.json([release("v2.0.0")]));
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=opfield&current=v1.9.9",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});

	it("returns the latest inference core build directly", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([
					release(`v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`),
					release(`v2.26.0-${LEGACY_CORE_RELEASE_LINE}.1`),
				]),
			);
		const response = await handleRequest(
			new Request(
				`https://updates.thesqlabs.com/opfield/releases?component=inference-core&current=v2.24.0-${LEGACY_CORE_RELEASE_LINE}.9`,
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "latest",
			target: { tag_name: `v2.26.0-${LEGACY_CORE_RELEASE_LINE}.1` },
		});
	});

	it("orders thesqlabs core builds after the earliest line", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([
					release(`v2.60.0-${LEGACY_CORE_RELEASE_LINE}.9`),
					release("v2.60.0-thesqlabs.1"),
					release(`v2.25.0-${LEGACY_CORE_RELEASE_LINE}.27`),
				]),
			);
		const response = await handleRequest(
			new Request(
				`https://updates.thesqlabs.com/opfield/releases?component=inference-core&current=v2.25.0-${LEGACY_CORE_RELEASE_LINE}.27`,
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "latest",
			target: { tag_name: "v2.60.0-thesqlabs.1" },
		});
	});

	it("orders opfield core builds after the thesqlabs line", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockImplementation(async () =>
				Response.json([
					release("v2.60.6-thesqlabs.6"),
					release("v2.61.0-opfield.1"),
					release("v2.61.0-thesqlabs.9"),
					release(`v2.60.0-${LEGACY_CORE_RELEASE_LINE}.40`),
				]),
			);
		const response = await handleRequest(
			new Request(
				"https://get.opfield.dev/opfield/releases?component=inference-core&current=v2.60.6-thesqlabs.6",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "latest",
			target: { tag_name: "v2.61.0-opfield.1" },
		});
		const current = await handleRequest(
			new Request(
				"https://get.opfield.dev/opfield/releases?component=inference-core&current=v2.61.0-opfield.1",
			),
			env,
			fetcher,
		);
		expect(current.status).toBe(204);
	});

	it.each([
		"opfield-inference",
		"inference-core",
	])("answers the %s core component from the core repository, stable only", async (component) => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockImplementation(async () =>
				Response.json([
					release("v2.62.0-opfield.1", true),
					release("v2.61.0-opfield.2"),
					release("v2.61.0-thesqlabs.9"),
				]),
			);
		for (const query of [
			`component=${component}`,
			`component=${component}&channel=preview`,
		]) {
			const response = await handleRequest(
				new Request(`https://get.opfield.dev/opfield/releases?${query}`),
				env,
				fetcher,
			);
			await expect(response.json()).resolves.toMatchObject({
				component,
				current: null,
				reason: "latest",
				target: { tag_name: "v2.61.0-opfield.2" },
			});
		}
		const upToDate = await handleRequest(
			new Request(
				`https://get.opfield.dev/opfield/releases?component=${component}&current=v2.61.0-opfield.2`,
			),
			env,
			fetcher,
		);
		expect(upToDate.status).toBe(204);
		const invalid = await handleRequest(
			new Request(
				`https://get.opfield.dev/opfield/releases?component=${component}&current=v2.61.0`,
			),
			env,
			fetcher,
		);
		expect(invalid.status).toBe(400);
		expect(fetcher.mock.calls[0]?.[0]).toBe(
			"https://api.github.com/repos/opfield/opfield-inference/releases?per_page=100&page=1",
		);
	});

	it("returns the latest component release when current is omitted", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json([release("v1.2.0-relay"), release("v1.2.1-relay")]),
			);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/releases?component=relay",
			),
			env,
			fetcher,
		);
		await expect(response.json()).resolves.toMatchObject({
			reason: "latest",
			target: { tag_name: "v1.2.1-relay" },
		});
	});

	it("does not keep the legacy root release path", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const response = await handleRequest(
			new Request("https://updates.thesqlabs.com/releases"),
			env,
			fetcher,
		);
		expect(response.status).toBe(404);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("answers the app only under the opfield component and package", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const component = await handleRequest(
			new Request(
				`https://get.opfield.dev/${LEGACY_UPDATE_NAMESPACE}/releases?component=${LEGACY_UPDATE_NAMESPACE}`,
			),
			env,
			fetcher,
		);
		expect(component.status).toBe(400);
		const artifact = await handleRequest(
			new Request(
				`https://get.opfield.dev/opfield/${LEGACY_UPDATE_NAMESPACE}/v2.12.5/${LEGACY_APP_IMAGE_MANIFEST_ASSET}`,
			),
			env,
			fetcher,
		);
		expect(artifact.status).toBe(404);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("rejects paths outside the release contract without upstream access", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/opfield/v2.9.11/../../secrets",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(404);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("streams the app manifest under either name and does not forward GitHub authorization to the signed redirect", async () => {
		for (const asset of [
			"opfield-image.update.json",
			LEGACY_APP_IMAGE_MANIFEST_ASSET,
		]) {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(
					Response.json({
						tag_name: "v2.9.11",
						name: null,
						body: null,
						html_url: "https://github.com/opfield/opfield/releases/tag/v2.9.11",
						published_at: "2026-08-27T00:00:00Z",
						draft: false,
						prerelease: false,
						assets: [
							{
								id: 123,
								name: asset,
								size: 7,
								content_type: "application/json",
							},
						],
					}),
				)
				.mockResolvedValueOnce(
					new Response(null, {
						status: 302,
						headers: {
							Location:
								"https://release-assets.githubusercontent.com/signed-download",
						},
					}),
				)
				.mockResolvedValueOnce(
					new Response("payload", {
						headers: { "Content-Type": "application/json" },
					}),
				);

			const response = await handleRequest(
				new Request(`https://get.opfield.dev/opfield/opfield/v2.9.11/${asset}`),
				env,
				fetcher,
			);
			expect(response.status).toBe(200);
			await expect(response.text()).resolves.toBe("payload");
			const redirectHeaders = new Headers(fetcher.mock.calls[2]?.[1]?.headers);
			expect(redirectHeaders.has("Authorization")).toBe(false);
		}
	});

	it("serves the latest stable server installer at the root with a short cache", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({
					...release("v2.12.0"),
					assets: [
						{ id: 7, name: "install.sh", size: 9, content_type: "text/x-sh" },
					],
				}),
			)
			.mockResolvedValueOnce(new Response("#!/bin/sh"));

		const response = await handleRequest(
			new Request("https://get.opfield.dev/"),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		await expect(response.text()).resolves.toBe("#!/bin/sh");
		expect(String(fetcher.mock.calls[0]?.[0])).toBe(
			"https://api.github.com/repos/opfield/opfield/releases/latest",
		);
		expect(String(fetcher.mock.calls[1]?.[0])).toContain("/releases/assets/7");
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
	});

	function licenseEndpointsDocument(issuedAt: string) {
		const payload = Buffer.from(
			JSON.stringify({
				kind: "license-endpoints",
				endpoints: ["https://license.opfield.dev"],
				issuedAt,
				expiresAt: "2027-12-31T00:00:00.000Z",
			}),
		).toString("base64url");
		return JSON.stringify({
			schemaVersion: 1,
			keyId: "k",
			payload,
			signature: "s",
		});
	}

	const BRANCH_DOCUMENT_URL =
		"https://api.github.com/repos/opfield/opfield/contents/license-endpoints.json?ref=license-endpoints";

	// GitHub as the license endpoints document sources see it: undefined leaves a source without a document, a number
	// makes it answer with that status, an error makes the request throw.
	function licenseEndpointsGitHub(sources: {
		branch?: string | number;
		release?: string | number | Error;
	}) {
		return vi.fn<typeof fetch>(async (input) => {
			const url = String(input);
			if (url === BRANCH_DOCUMENT_URL) {
				if (sources.branch === undefined)
					return new Response("", { status: 404 });
				if (typeof sources.branch === "number")
					return new Response("", { status: sources.branch });
				return new Response(sources.branch);
			}
			if (url.endsWith("/releases/latest")) {
				if (sources.release instanceof Error) throw sources.release;
				if (typeof sources.release === "number")
					return new Response("", { status: sources.release });
				return Response.json({
					...release("v2.12.0"),
					assets:
						sources.release === undefined
							? []
							: [
									{
										id: 9,
										name: "license-endpoints.json",
										size: sources.release.length,
										content_type: "application/json",
									},
								],
				});
			}
			if (
				url.endsWith("/releases/assets/9") &&
				typeof sources.release === "string"
			)
				return new Response(sources.release);
			throw new Error(`Unexpected request ${url}`);
		});
	}

	it("serves the license endpoints document of the latest stable release under every host name", async () => {
		const released = licenseEndpointsDocument("2026-11-18T17:00:00.000Z");
		const fetcher = licenseEndpointsGitHub({ release: released });
		for (const [host, namespace] of [
			["get.opfield.dev", "opfield"],
			["updates.thesqlabs.com", "opfield"],
			["get.opfield.dev", LEGACY_UPDATE_NAMESPACE],
		]) {
			fetcher.mockClear();
			const response = await handleRequest(
				new Request(`https://${host}/${namespace}/license-endpoints.json`),
				env,
				fetcher,
			);
			expect(response.status).toBe(200);
			await expect(response.text()).resolves.toBe(released);
			const urls = fetcher.mock.calls.map(([input]) => String(input));
			expect(urls).toContain(BRANCH_DOCUMENT_URL);
			expect(urls).toContain(
				"https://api.github.com/repos/opfield/opfield/releases/latest",
			);
			expect(urls.some((url) => url.endsWith("/releases/assets/9"))).toBe(true);
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
			expect(response.headers.get("Content-Type")).toBe("application/json");
		}
	});

	it("serves the license endpoints document re-signed on the branch once it is newer than the release's", async () => {
		const renewed = licenseEndpointsDocument("2026-11-30T04:23:00.000Z");
		const response = await handleRequest(
			new Request("https://get.opfield.dev/opfield/license-endpoints.json"),
			env,
			licenseEndpointsGitHub({
				branch: renewed,
				release: licenseEndpointsDocument("2026-11-18T17:00:00.000Z"),
			}),
		);
		expect(response.status).toBe(200);
		await expect(response.text()).resolves.toBe(renewed);
	});

	it("serves the license endpoints document of a release issued after the branch's", async () => {
		const released = licenseEndpointsDocument("2026-12-02T10:00:00.000Z");
		const response = await handleRequest(
			new Request("https://get.opfield.dev/opfield/license-endpoints.json"),
			env,
			licenseEndpointsGitHub({
				branch: licenseEndpointsDocument("2026-11-30T04:23:00.000Z"),
				release: released,
			}),
		);
		expect(response.status).toBe(200);
		await expect(response.text()).resolves.toBe(released);
	});

	it("serves the license endpoints document of the source that answers when the other fails", async () => {
		const renewed = licenseEndpointsDocument("2026-11-30T04:23:00.000Z");
		const released = licenseEndpointsDocument("2026-11-18T17:00:00.000Z");
		for (const [sources, expected] of [
			[{ branch: renewed, release: 502 }, renewed],
			[{ branch: 500, release: released }, released],
			[{ branch: "not a document", release: released }, released],
			[{ branch: renewed, release: new TypeError("Network error") }, renewed],
		] as const) {
			const response = await handleRequest(
				new Request("https://get.opfield.dev/opfield/license-endpoints.json"),
				env,
				licenseEndpointsGitHub(sources),
			);
			expect(response.status).toBe(200);
			await expect(response.text()).resolves.toBe(expected);
		}
	});

	it("answers HEAD for the license endpoints document without a body", async () => {
		const renewed = licenseEndpointsDocument("2026-11-30T04:23:00.000Z");
		const response = await handleRequest(
			new Request("https://get.opfield.dev/opfield/license-endpoints.json", {
				method: "HEAD",
			}),
			env,
			licenseEndpointsGitHub({ branch: renewed }),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Length")).toBe(String(renewed.length));
		await expect(response.text()).resolves.toBe("");
	});

	it("answers 404 while neither the branch nor the latest release carries a license endpoints document", async () => {
		const response = await handleRequest(
			new Request("https://get.opfield.dev/opfield/license-endpoints.json"),
			env,
			licenseEndpointsGitHub({}),
		);
		expect(response.status).toBe(404);
	});

	it("answers 502 when no license endpoints document can be read and a source failed", async () => {
		const response = await handleRequest(
			new Request("https://get.opfield.dev/opfield/license-endpoints.json"),
			env,
			licenseEndpointsGitHub({ branch: 503 }),
		);
		expect(response.status).toBe(502);
	});

	it("serves a release's node installers in the GitHub download layout", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({
					...release("v2.12.0"),
					assets: [
						{
							id: 8,
							name: "setup-node.sh",
							size: 9,
							content_type: "text/x-sh",
						},
					],
				}),
			)
			.mockResolvedValueOnce(new Response("#!/bin/sh"));

		const response = await handleRequest(
			new Request(
				"https://get.opfield.dev/opfield/releases/download/v2.12.0/setup-node.sh",
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		expect(String(fetcher.mock.calls[0]?.[0])).toBe(
			"https://api.github.com/repos/opfield/opfield/releases/tags/v2.12.0",
		);
		expect(response.headers.get("Cache-Control")).toContain("immutable");
	});

	it.each([
		"opfield-node-installers.sha256",
		"opfield-node-installers.sha256.update.json",
		// legacy-name: the checksum list of releases before 2.12.1.
		`${LEGACY_INSTALLER_CHECKSUMS_ASSET}`,
	])("serves the installer checksum list %s", async (name) => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({
					...release("v2.12.1"),
					assets: [{ id: 9, name, size: 9, content_type: "text/plain" }],
				}),
			)
			.mockResolvedValueOnce(new Response("abc  setup-node.sh"));

		const response = await handleRequest(
			new Request(
				`https://get.opfield.dev/opfield/releases/download/v2.12.1/${name}`,
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
	});

	it.each([
		"https://get.opfield.dev/opfield/releases/download/v2.12.0-docker/setup-node.sh",
		"https://get.opfield.dev/opfield/releases/download/v2.12.0/docker-compose.yml",
		"https://get.opfield.dev/opfield/releases/latest/download/../secrets",
	])("refuses installer paths outside the allowlist: %s", async (url) => {
		const fetcher = vi.fn<typeof fetch>();
		const response = await handleRequest(new Request(url), env, fetcher);
		expect(response.status).toBe(404);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("answers HEAD from release metadata without downloading the asset", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			Response.json({
				tag_name: "v2.9.11-docker",
				name: null,
				body: null,
				html_url:
					"https://github.com/opfield/opfield/releases/tag/v2.9.11-docker",
				published_at: "2026-08-27T00:00:00Z",
				draft: false,
				prerelease: false,
				assets: [
					{
						id: 456,
						name: "docker-daemon-linux-amd64",
						size: 1024,
						content_type: "application/octet-stream",
					},
				],
			}),
		);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/docker-daemon/v2.9.11-docker/docker-daemon-linux-amd64",
				{
					method: "HEAD",
				},
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Length")).toBe("1024");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("reads inference core assets from the private core repository", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			Response.json({
				tag_name: `v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
				name: null,
				body: null,
				html_url: `https://github.com/opfield/inference-core/releases/tag/v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
				published_at: "2026-08-27T00:00:00Z",
				draft: false,
				prerelease: false,
				assets: [
					{
						id: 789,
						name: "opencodex-image.update.json",
						size: 2048,
						content_type: "application/json",
					},
				],
			}),
		);
		const response = await handleRequest(
			new Request(
				`https://updates.thesqlabs.com/opfield/inference-core/v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21/opencodex-image.update.json`,
				{ method: "HEAD" },
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		expect(fetcher.mock.calls[0]?.[0]).toBe(
			`https://api.github.com/repos/opfield/opfield-inference/releases/tags/v2.25.0-${LEGACY_CORE_RELEASE_LINE}.21`,
		);
		const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
		expect(headers.get("Authorization")).toBe("Bearer private-core-token");
	});

	it("serves both core manifests under opfield-inference and only the earlier one under inference-core", async () => {
		const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
			Response.json({
				...release("v2.61.0-opfield.2"),
				assets: [
					{
						id: 790,
						name: "opfield-inference-image.update.json",
						size: 2048,
						content_type: "application/json",
					},
					{
						id: 791,
						name: "opencodex-image.update.json",
						size: 2048,
						content_type: "application/json",
					},
				],
			}),
		);
		for (const path of [
			"opfield-inference/v2.61.0-opfield.2/opfield-inference-image.update.json",
			"opfield-inference/v2.61.0-opfield.2/opencodex-image.update.json",
			"opfield-inference/v2.60.0-thesqlabs.6/opencodex-image.update.json",
			"inference-core/v2.61.0-opfield.2/opencodex-image.update.json",
		]) {
			const response = await handleRequest(
				new Request(`https://get.opfield.dev/opfield/${path}`, {
					method: "HEAD",
				}),
				env,
				fetcher,
			);
			expect(response.status, path).toBe(200);
		}
		expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
			"https://api.github.com/repos/opfield/opfield-inference/releases/tags/v2.61.0-opfield.2",
			"https://api.github.com/repos/opfield/opfield-inference/releases/tags/v2.61.0-opfield.2",
			"https://api.github.com/repos/opfield/opfield-inference/releases/tags/v2.60.0-thesqlabs.6",
			"https://api.github.com/repos/opfield/opfield-inference/releases/tags/v2.61.0-opfield.2",
		]);
		for (const path of [
			"inference-core/v2.61.0-opfield.2/opfield-inference-image.update.json",
			"opfield-inference/v2.61.0/opfield-inference-image.update.json",
			`opfield-inference/v2.61.0-opfield.2/${LEGACY_APP_IMAGE_MANIFEST_ASSET}`,
		]) {
			const refused = await handleRequest(
				new Request(`https://get.opfield.dev/opfield/${path}`),
				env,
				fetcher,
			);
			expect(refused.status, path).toBe(404);
		}
		expect(fetcher).toHaveBeenCalledTimes(4);
	});

	it("serves witness artifacts from the Opfield release", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			Response.json({
				...release("v2.12.0"),
				assets: [
					{
						id: 901,
						name: "witness-clickhouse-keeper-25.8.28.1-linux-arm64.update.json",
						size: 512,
						content_type: "application/json",
					},
				],
			}),
		);
		const response = await handleRequest(
			new Request(
				"https://updates.thesqlabs.com/opfield/witness-clickhouse-keeper/v2.12.0/witness-clickhouse-keeper-25.8.28.1-linux-arm64.update.json",
				{ method: "HEAD" },
			),
			env,
			fetcher,
		);
		expect(response.status).toBe(200);
		expect(fetcher.mock.calls[0]?.[0]).toBe(
			"https://api.github.com/repos/opfield/opfield/releases/tags/v2.12.0",
		);
		for (const path of [
			"witness-clickhouse-keeper/v2.12.0-relay/witness-clickhouse-keeper-25.8.28.1-linux-arm64",
			"witness-clickhouse-keeper/v2.12.0/witness-clickhouse-keeper-25.8.28.1-linux-riscv64",
			`witness-clickhouse-keeper/v2.12.0/${LEGACY_APP_IMAGE_MANIFEST_ASSET}`,
		]) {
			const refused = await handleRequest(
				new Request(`https://updates.thesqlabs.com/opfield/${path}`),
				env,
				fetcher,
			);
			expect(refused.status).toBe(404);
		}
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
