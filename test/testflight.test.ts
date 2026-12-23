import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppStoreConnectError,
  buildTestFlightRequests,
  createAppStoreConnectClient,
  executeTestFlightRequests,
  planTestFlightSubmission,
  publishTestFlightRequests
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "adk-testflight-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function manifest(overrides = {}) {
  return {
    schemaVersion: 1 as const,
    app: { name: "Spoonjoy", bundleId: "app.spoonjoy", primaryLocale: "en-US" },
    team: { teamId: "743GT2AJ24", providerPublicId: "5550100289" },
    channels: [
      {
        id: "ios-testflight",
        platform: "ios" as const,
        distribution: "testflight" as const,
        bundleId: "app.spoonjoy",
        buildCommand: "yarn rw build web && yarn cap sync",
        packageCommand: "xcodebuild archive",
        store: {
          version: "1.0",
          copyright: "Copyright 2026",
          category: "FOOD_AND_DRINK",
          privacy: { policyUrl: "https://spoonjoy.app/privacy", collectsData: true },
          exportCompliance: { usesEncryption: true, exempt: true }
        },
        testflight: {
          groups: [
            { name: "Spoonjoy Internal", type: "internal" as const, feedbackEnabled: true },
            {
              name: "Spoonjoy Friends",
              type: "external" as const,
              publicLinkEnabled: true,
              publicLinkLimitEnabled: true,
              publicLinkLimit: 100,
              feedbackEnabled: true
            }
          ],
          build: { whatsNew: "Try the pantry-friendly recipe flow.", autoNotifyEnabled: false, notifyTesters: true },
          betaApp: {
            description: "Spoonjoy helps you turn what you have into something worth eating.",
            feedbackEmail: "beta@spoonjoy.app",
            marketingUrl: "https://spoonjoy.app"
          },
          betaReview: {
            contactFirstName: "Ari",
            contactLastName: "Mendelow",
            contactPhone: "+12065550100",
            contactEmail: "ari@example.com",
            demoAccountRequired: false,
            notes: "No login is required for the first beta build."
          },
          ...overrides
        }
      }
    ]
  };
}

describe("TestFlight submission planner", () => {
  it("plans a complete internal and external beta lane", () => {
    expect(planTestFlightSubmission({ manifest: manifest(), channelId: "ios-testflight" })).toEqual({
      ok: true,
      actions: [
        { type: "upload-testflight-build", channelId: "ios-testflight", platform: "IOS" },
        { type: "wait-for-processed-build", channelId: "ios-testflight", platform: "IOS" },
        { type: "set-build-export-compliance", channelId: "ios-testflight", platform: "IOS" },
        { type: "ensure-beta-app-localization", channelId: "ios-testflight", platform: "IOS", locale: "en-US" },
        { type: "configure-beta-groups", channelId: "ios-testflight", platform: "IOS", groupCount: 2 },
        { type: "attach-build-to-beta-groups", channelId: "ios-testflight", platform: "IOS", groupCount: 2 },
        { type: "set-beta-build-test-info", channelId: "ios-testflight", platform: "IOS", locale: "en-US" },
        {
          type: "configure-beta-review-detail",
          channelId: "ios-testflight",
          platform: "IOS",
          externalGroupCount: 1
        },
        {
          type: "submit-external-beta-review",
          channelId: "ios-testflight",
          platform: "IOS",
          externalGroupCount: 1
        },
        { type: "notify-beta-testers", channelId: "ios-testflight", platform: "IOS" }
      ],
      blockers: []
    });
  });

  it("blocks missing TestFlight essentials before publishing", () => {
    const blocked = manifest({
      groups: [],
      build: {},
      betaReview: { demoAccountRequired: true }
    });
    blocked.team.providerPublicId = undefined;
    blocked.channels[0]!.store = { ...blocked.channels[0]!.store, exportCompliance: undefined };

    expect(planTestFlightSubmission({ manifest: blocked, channelId: "ios-testflight" }).blockers).toEqual([
      {
        code: "testflight-groups-required",
        message: "Declare at least one TestFlight beta group before publishing.",
        evidence: { channelId: "ios-testflight" }
      },
      {
        code: "testflight-whats-new-required",
        message: "TestFlight builds need tester-facing what-to-test notes.",
        evidence: { channelId: "ios-testflight", locale: "en-US" }
      },
      {
        code: "export-compliance-required",
        message: "Export compliance metadata is required before TestFlight distribution.",
        evidence: { channelId: "ios-testflight" }
      },
      {
        code: "provider-public-id-required",
        message: "Add providerPublicId to the manifest so upload commands can disambiguate the Apple provider.",
        evidence: { teamId: "743GT2AJ24" }
      }
    ]);
  });

  it("treats absent group arrays as a planning blocker", () => {
    const absentGroups = manifest({ groups: undefined });

    expect(planTestFlightSubmission({ manifest: absentGroups, channelId: "ios-testflight" }).blockers).toContainEqual({
      code: "testflight-groups-required",
      message: "Declare at least one TestFlight beta group before publishing.",
      evidence: { channelId: "ios-testflight" }
    });
  });

  it("plans a simple internal-only lane without external review or notifications", () => {
    const internalOnly = manifest({
      groups: [{ name: "Spoonjoy Internal", type: "internal" as const }],
      build: { whatsNew: "Internal notes only." }
    });

    expect(planTestFlightSubmission({ manifest: internalOnly, channelId: "ios-testflight" })).toEqual({
      ok: true,
      actions: [
        { type: "upload-testflight-build", channelId: "ios-testflight", platform: "IOS" },
        { type: "wait-for-processed-build", channelId: "ios-testflight", platform: "IOS" },
        { type: "set-build-export-compliance", channelId: "ios-testflight", platform: "IOS" },
        { type: "ensure-beta-app-localization", channelId: "ios-testflight", platform: "IOS", locale: "en-US" },
        { type: "configure-beta-groups", channelId: "ios-testflight", platform: "IOS", groupCount: 1 },
        { type: "attach-build-to-beta-groups", channelId: "ios-testflight", platform: "IOS", groupCount: 1 },
        { type: "set-beta-build-test-info", channelId: "ios-testflight", platform: "IOS", locale: "en-US" }
      ],
      blockers: []
    });
  });

  it("blocks external beta review when contact or demo credentials are missing", () => {
    const blocked = manifest({
      groups: [{ name: "External", type: "external" as const }],
      build: { whatsNew: "External beta notes." },
      betaReview: { contactFirstName: "Ari", demoAccountRequired: true }
    });

    expect(planTestFlightSubmission({ manifest: blocked, channelId: "ios-testflight" }).blockers).toEqual([
      {
        code: "beta-review-contact-required",
        message: "External TestFlight groups require beta review contact details.",
        evidence: {
          channelId: "ios-testflight",
          missingFields: ["contactLastName", "contactPhone", "contactEmail"]
        }
      },
      {
        code: "beta-review-demo-account-required",
        message: "Beta review demo credentials are required when demoAccountRequired is true.",
        evidence: { channelId: "ios-testflight" }
      }
    ]);
  });

  it("uses beta app privacy metadata and falls back to en-US when app locale is absent", () => {
    const noLocale = manifest({
      groups: [{ name: "Untyped Group" }],
      build: { whatsNew: "No locale manifest." },
      betaApp: { privacyPolicyUrl: "https://beta.spoonjoy.app/privacy", feedbackEmail: "beta@spoonjoy.app" }
    });
    noLocale.app.primaryLocale = undefined;

    expect(planTestFlightSubmission({ manifest: noLocale, channelId: "ios-testflight" }).actions).toContainEqual({
      type: "ensure-beta-app-localization",
      channelId: "ios-testflight",
      platform: "IOS",
      locale: "en-US"
    });
    expect(
      buildTestFlightRequests({
        manifest: noLocale,
        channelId: "ios-testflight",
        appId: "app-123",
        buildId: "build-123"
      })
    ).toContainEqual({
      method: "POST",
      path: "/v1/betaGroups",
      body: {
        data: {
          type: "betaGroups",
          attributes: { name: "Untyped Group" },
          relationships: {
            app: { data: { type: "apps", id: "app-123" } },
            builds: { data: [{ type: "builds", id: "build-123" }] }
          }
        }
      }
    });
  });

  it("blocks demo review credentials when only the password is missing", () => {
    const blocked = manifest({
      groups: [{ name: "External", type: "external" as const }],
      build: { whatsNew: "External beta notes." },
      betaReview: {
        contactFirstName: "Ari",
        contactLastName: "Mendelow",
        contactPhone: "+12065550100",
        contactEmail: "ari@example.com",
        demoAccountRequired: true,
        demoAccountName: "demo@example.com"
      }
    });

    expect(planTestFlightSubmission({ manifest: blocked, channelId: "ios-testflight" }).blockers).toContainEqual({
      code: "beta-review-demo-account-required",
      message: "Beta review demo credentials are required when demoAccountRequired is true.",
      evidence: { channelId: "ios-testflight" }
    });
  });
});

describe("TestFlight request builder", () => {
  it("builds official App Store Connect requests for groups, build notes, review, and notifications", () => {
    expect(
      buildTestFlightRequests({
        manifest: manifest(),
        channelId: "ios-testflight",
        appId: "app-123",
        buildId: "build-123",
        buildBetaDetailId: "beta-detail-123",
        betaAppReviewDetailId: "review-detail-123",
        groupIdsByName: { "Spoonjoy Internal": "group-1" }
      })
    ).toEqual([
      {
        method: "PATCH",
        path: "/v1/builds/build-123",
        body: {
          data: {
            type: "builds",
            id: "build-123",
            attributes: { usesNonExemptEncryption: false }
          }
        }
      },
      {
        method: "POST",
        path: "/v1/betaAppLocalizations",
        body: {
          data: {
            type: "betaAppLocalizations",
            attributes: {
              locale: "en-US",
              description: "Spoonjoy helps you turn what you have into something worth eating.",
              feedbackEmail: "beta@spoonjoy.app",
              marketingUrl: "https://spoonjoy.app",
              privacyPolicyUrl: "https://spoonjoy.app/privacy"
            },
            relationships: { app: { data: { type: "apps", id: "app-123" } } }
          }
        }
      },
      {
        method: "POST",
        path: "/v1/betaGroups/group-1/relationships/builds",
        body: { data: [{ type: "builds", id: "build-123" }] }
      },
      {
        method: "POST",
        path: "/v1/betaGroups",
        body: {
          data: {
            type: "betaGroups",
            attributes: {
              name: "Spoonjoy Friends",
              isInternalGroup: false,
              publicLinkEnabled: true,
              publicLinkLimitEnabled: true,
              publicLinkLimit: 100,
              feedbackEnabled: true
            },
            relationships: {
              app: { data: { type: "apps", id: "app-123" } },
              builds: { data: [{ type: "builds", id: "build-123" }] }
            }
          }
        }
      },
      {
        method: "POST",
        path: "/v1/betaBuildLocalizations",
        body: {
          data: {
            type: "betaBuildLocalizations",
            attributes: { locale: "en-US", whatsNew: "Try the pantry-friendly recipe flow." },
            relationships: { build: { data: { type: "builds", id: "build-123" } } }
          }
        }
      },
      {
        method: "PATCH",
        path: "/v1/buildBetaDetails/beta-detail-123",
        body: {
          data: {
            type: "buildBetaDetails",
            id: "beta-detail-123",
            attributes: { autoNotifyEnabled: false }
          }
        }
      },
      {
        method: "PATCH",
        path: "/v1/betaAppReviewDetails/review-detail-123",
        body: {
          data: {
            type: "betaAppReviewDetails",
            id: "review-detail-123",
            attributes: {
              contactFirstName: "Ari",
              contactLastName: "Mendelow",
              contactPhone: "+12065550100",
              contactEmail: "ari@example.com",
              demoAccountRequired: false,
              notes: "No login is required for the first beta build."
            }
          }
        }
      },
      {
        method: "POST",
        path: "/v1/betaAppReviewSubmissions",
        body: {
          data: {
            type: "betaAppReviewSubmissions",
            relationships: { build: { data: { type: "builds", id: "build-123" } } }
          }
        }
      },
      {
        method: "POST",
        path: "/v1/buildBetaNotifications",
        body: {
          data: {
            type: "buildBetaNotifications",
            relationships: { build: { data: { type: "builds", id: "build-123" } } }
          }
        }
      }
    ]);
  });

  it("requires dependent App Store Connect IDs only when the manifest needs them", () => {
    expect(() =>
      buildTestFlightRequests({
        manifest: manifest(),
        channelId: "ios-testflight",
        appId: "app-123",
        buildId: "build-123"
      })
    ).toThrow("buildBetaDetailId is required");

    expect(() =>
      buildTestFlightRequests({
        manifest: manifest({ build: { whatsNew: "Notes" } }),
        channelId: "ios-testflight",
        appId: "app-123",
        buildId: "build-123"
      })
    ).toThrow("betaAppReviewDetailId is required");
  });

  it("rejects missing TestFlight channels", () => {
    expect(() =>
      buildTestFlightRequests({
        manifest: manifest(),
        channelId: "missing",
        appId: "app-123",
        buildId: "build-123"
      })
    ).toThrow("TestFlight channel not found or incomplete: missing");
  });

  it("skips beta app and build localizations when the manifest has no beta copy, privacy URL or build notes", () => {
    const bare = manifest({
      groups: [{ name: "Spoonjoy Internal", type: "internal" as const }],
      build: {},
      betaApp: undefined
    });
    delete (bare.channels[0]!.store as { privacy?: unknown }).privacy;

    const paths = buildTestFlightRequests({
      manifest: bare,
      channelId: "ios-testflight",
      appId: "app-123",
      buildId: "build-123",
      groupIdsByName: { "Spoonjoy Internal": "group-1" }
    }).map((request) => request.path);

    expect(paths).not.toContain("/v1/betaAppLocalizations");
    expect(paths).not.toContain("/v1/betaBuildLocalizations");
  });

  it("creates internal groups when no existing group id is supplied", () => {
    const internal = manifest({
      groups: [{ name: "Spoonjoy Internal", type: "internal" as const }],
      build: { whatsNew: "Internal build notes." }
    });

    expect(
      buildTestFlightRequests({
        manifest: internal,
        channelId: "ios-testflight",
        appId: "app-123",
        buildId: "build-123"
      })
    ).toContainEqual({
      method: "POST",
      path: "/v1/betaGroups",
      body: {
        data: {
          type: "betaGroups",
          attributes: { name: "Spoonjoy Internal", isInternalGroup: true },
          relationships: {
            app: { data: { type: "apps", id: "app-123" } },
            builds: { data: [{ type: "builds", id: "build-123" }] }
          }
        }
      }
    });
  });
});

describe("TestFlight request execution", () => {
  it("executes requests sequentially through the ASC client and redacts responses", async () => {
    const calls: string[] = [];
    const client = createAppStoreConnectClient({
      auth: {
        issuerId: "issuer",
        keyId: "KEY",
        privateKeyPem: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString()
      },
      fetch: async (url, init) => {
        calls.push(`${init?.method} ${String(url)} ${init?.body}`);
        return new Response(JSON.stringify({ token: "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiIxMjMifQ.signature" }), { status: 200 });
      }
    });

    await expect(
      executeTestFlightRequests({
        client,
        requests: [{ method: "POST", path: "/v1/buildBetaNotifications", body: { data: { type: "buildBetaNotifications" } } }]
      })
    ).resolves.toEqual({ ok: true, results: [{ token: "[REDACTED_JWT]" }] });
    expect(calls).toEqual([
      'POST https://api.appstoreconnect.apple.com/v1/buildBetaNotifications {"data":{"type":"buildBetaNotifications"}}'
    ]);
  });

  it("skips build export compliance PATCH requests when the desired value is already set", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        return {
          data: {
            type: "builds",
            id: "build-123",
            attributes: { usesNonExemptEncryption: false }
          }
        };
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "PATCH",
            path: "/v1/builds/build-123",
            body: {
              data: {
                type: "builds",
                id: "build-123",
                attributes: { usesNonExemptEncryption: false }
              }
            }
          },
          {
            method: "POST",
            path: "/v1/buildBetaNotifications",
            body: { data: { type: "buildBetaNotifications" } }
          }
        ]
      })
    ).resolves.toEqual({
      ok: true,
      results: [
        {
          ok: true,
          skipped: true,
          path: "/v1/builds/build-123",
          reason: "build-export-compliance-already-set",
          usesNonExemptEncryption: false
        },
        { ok: true }
      ]
    });
    expect(calls).toEqual(["GET /v1/builds/build-123", "POST /v1/buildBetaNotifications"]);
  });

  it("executes build export compliance PATCH requests when idempotency cannot be proven", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        return {
          data: {
            type: "builds",
            id: "build-123",
            attributes: {}
          }
        };
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "PATCH",
            path: "/v1/builds/build-123",
            body: {
              data: {
                type: "builds",
                id: "build-123",
                attributes: {}
              }
            }
          },
          {
            method: "PATCH",
            path: "/v1/builds/build-123",
            body: {
              data: {
                type: "builds",
                id: "build-123",
                attributes: { usesNonExemptEncryption: false }
              }
            }
          }
        ]
      })
    ).resolves.toEqual({ ok: true, results: [{ ok: true }, { ok: true }] });
    expect(calls).toEqual([
      'PATCH /v1/builds/build-123 {"data":{"type":"builds","id":"build-123","attributes":{}}}',
      "GET /v1/builds/build-123",
      'PATCH /v1/builds/build-123 {"data":{"type":"builds","id":"build-123","attributes":{"usesNonExemptEncryption":false}}}'
    ]);
  });

  it("patches existing TestFlight localizations and skips already attached group builds", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        if (path === "/v1/apps/app-123/betaAppLocalizations") {
          return {
            data: [
              {
                type: "betaAppLocalizations",
                id: "app-loc-1",
                attributes: { locale: "en-US" }
              }
            ]
          };
        }
        if (path === "/v1/betaGroups/group-1/relationships/builds") {
          return {
            data: [{ type: "builds", id: "build-123" }]
          };
        }
        if (path === "/v1/builds/build-123/betaBuildLocalizations") {
          return {
            data: [
              {
                type: "betaBuildLocalizations",
                id: "build-loc-1",
                attributes: { locale: "en-US" }
              }
            ]
          };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/betaAppLocalizations",
            body: {
              data: {
                type: "betaAppLocalizations",
                attributes: { locale: "en-US", description: "Spoonjoy", feedbackEmail: "beta@spoonjoy.app" },
                relationships: { app: { data: { type: "apps", id: "app-123" } } }
              }
            }
          },
          {
            method: "POST",
            path: "/v1/betaGroups/group-1/relationships/builds",
            body: { data: [{ type: "builds", id: "build-123" }] }
          },
          {
            method: "POST",
            path: "/v1/betaBuildLocalizations",
            body: {
              data: {
                type: "betaBuildLocalizations",
                attributes: { locale: "en-US", whatsNew: "Internal dogfood." },
                relationships: { build: { data: { type: "builds", id: "build-123" } } }
              }
            }
          }
        ]
      })
    ).resolves.toEqual({
      ok: true,
      results: [
        { ok: true },
        {
          ok: true,
          skipped: true,
          path: "/v1/betaGroups/group-1/relationships/builds",
          reason: "beta-group-build-relationship-already-set",
          buildIds: ["build-123"]
        },
        { ok: true }
      ]
    });
    expect(calls).toEqual([
      "GET /v1/apps/app-123/betaAppLocalizations",
      'PATCH /v1/betaAppLocalizations/app-loc-1 {"data":{"type":"betaAppLocalizations","id":"app-loc-1","attributes":{"description":"Spoonjoy","feedbackEmail":"beta@spoonjoy.app"}}}',
      "GET /v1/betaGroups/group-1/relationships/builds",
      "GET /v1/builds/build-123/betaBuildLocalizations",
      'PATCH /v1/betaBuildLocalizations/build-loc-1 {"data":{"type":"betaBuildLocalizations","id":"build-loc-1","attributes":{"whatsNew":"Internal dogfood."}}}'
    ]);
  });

  it("sends What's New again without the characters App Store Connect refuses, and says which", async () => {
    // The notes and the answer that stopped Poopalz 1.0 (27) on 2026-12-22.
    const whatsNew = "New in this build:\n• Sample feed: 💪 in place of 🫡, which Apple draws cut off (#108)\n• Reaction pills fit their emoji at the largest text sizes (#106)\n• Keep the wheel full size under a heading in very large text (#105)\n• Update to Ouro UI v1.3.1326 (#104)\n• Stop the feed paging test failing at random (#103)\n• Keep the wheel clear of the page buttons on the open Duo held wide (#102)\n• Update to Ouro UI v1.3.1325 (#101)\n• Widget, lock screen and control: one tap to the wheel (#78)\n• Keep the clock, the tabs and the + clear of the page on every iPhone (#94)\n• Update to Ouro UI v1.3.1324 (#99)\n• Ask who invited you when the invite got lost on the way (#86)\n• Check the sites with Ouro check from Ouro UI v1.3.1324 (#98)";
    const sent: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async () => ({ data: [] }),
      request: async ({ body }) => {
        sent.push((body as { data: { attributes: { whatsNew: string } } }).data.attributes.whatsNew);
        if (/[💪🫡]/u.test(sent.at(-1)!)) {
          throw new AppStoreConnectError({ status: 409, code: "ENTITY_ERROR.ATTRIBUTE.INVALID.INVALID_TEXT", retryable: true, message: "An attribute value has invalid text.: Text for whatsNew contains invalid characters:'[💪, 🫡]'." });
        }
        return { ok: true };
      }
    };
    const body = { data: { type: "betaBuildLocalizations", attributes: { locale: "en-US", whatsNew }, relationships: { build: { data: { type: "builds", id: "build-123" } } } } };
    await expect(executeTestFlightRequests({ client, requests: [{ method: "POST", path: "/v1/betaBuildLocalizations", body }] }))
      .resolves.toEqual({ ok: true, results: [{ ok: true }], takenOut: ["💪", "🫡"] });
    expect(sent).toEqual([whatsNew, whatsNew.replace("feed: 💪 in place of 🫡, which", "feed: in place of, which")]);
  });

  it("keeps beta app localization creates when no existing localization can be resolved", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        if (path === "/v1/apps/app-123/betaAppLocalizations") {
          return {
            data: [
              {
                type: "betaAppLocalizations",
                id: "app-loc-fr",
                attributes: { locale: "fr-FR" }
              }
            ]
          };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/betaAppLocalizations",
            body: {
              data: {
                type: "betaAppLocalizations",
                attributes: { locale: "en-US", description: "No app relationship yet." }
              }
            }
          },
          {
            method: "POST",
            path: "/v1/betaAppLocalizations",
            body: {
              data: {
                type: "betaAppLocalizations",
                attributes: { locale: "en-US", description: "No matching locale yet." },
                relationships: { app: { data: { type: "apps", id: "app-123" } } }
              }
            }
          }
        ]
      })
    ).resolves.toEqual({ ok: true, results: [{ ok: true }, { ok: true }] });
    expect(calls).toEqual([
      'POST /v1/betaAppLocalizations {"data":{"type":"betaAppLocalizations","attributes":{"locale":"en-US","description":"No app relationship yet."}}}',
      "GET /v1/apps/app-123/betaAppLocalizations",
      'POST /v1/betaAppLocalizations {"data":{"type":"betaAppLocalizations","attributes":{"locale":"en-US","description":"No matching locale yet."},"relationships":{"app":{"data":{"type":"apps","id":"app-123"}}}}}'
    ]);
  });

  it("keeps beta build localization creates when no existing localization can be resolved", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        if (path === "/v1/builds/build-123/betaBuildLocalizations") {
          return {
            data: [
              {
                type: "betaBuildLocalizations",
                id: "build-loc-fr",
                attributes: { locale: "fr-FR" }
              }
            ]
          };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/betaBuildLocalizations",
            body: {
              data: {
                type: "betaBuildLocalizations",
                attributes: { locale: "en-US", whatsNew: "No build relationship yet." }
              }
            }
          },
          {
            method: "POST",
            path: "/v1/betaBuildLocalizations",
            body: {
              data: {
                type: "betaBuildLocalizations",
                attributes: { locale: "en-US", whatsNew: "No matching locale yet." },
                relationships: { build: { data: { type: "builds", id: "build-123" } } }
              }
            }
          }
        ]
      })
    ).resolves.toEqual({ ok: true, results: [{ ok: true }, { ok: true }] });
    expect(calls).toEqual([
      'POST /v1/betaBuildLocalizations {"data":{"type":"betaBuildLocalizations","attributes":{"locale":"en-US","whatsNew":"No build relationship yet."}}}',
      "GET /v1/builds/build-123/betaBuildLocalizations",
      'POST /v1/betaBuildLocalizations {"data":{"type":"betaBuildLocalizations","attributes":{"locale":"en-US","whatsNew":"No matching locale yet."},"relationships":{"build":{"data":{"type":"builds","id":"build-123"}}}}}'
    ]);
  });

  it("executes beta group build relationship requests when only some attachments are idempotent", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        if (path === "/v1/betaGroups/group-empty/relationships/builds") {
          return { data: [] };
        }
        if (path === "/v1/betaGroups/group-mixed/relationships/builds") {
          return { data: [{ type: "builds", id: "build-already-attached" }] };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        return { ok: true };
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/betaGroups/group-invalid/relationships/builds",
            body: { data: { type: "builds", id: "build-object-not-array" } }
          },
          {
            method: "POST",
            path: "/v1/betaGroups/group-invalid/relationships/builds",
            body: { data: [{ type: "builds", id: "" }, { type: "builds" }] }
          },
          {
            method: "POST",
            path: "/v1/betaGroups/group-empty/relationships/builds",
            body: { data: [{ type: "builds", id: "build-new" }] }
          },
          {
            method: "POST",
            path: "/v1/betaGroups/group-mixed/relationships/builds",
            body: {
              data: [
                { type: "builds", id: "build-already-attached" },
                { type: "builds", id: "build-missing" }
              ]
            }
          }
        ]
      })
    ).resolves.toEqual({ ok: true, results: [{ ok: true }, { ok: true }, { ok: true }, { ok: true }] });
    expect(calls).toEqual([
      'POST /v1/betaGroups/group-invalid/relationships/builds {"data":{"type":"builds","id":"build-object-not-array"}}',
      'POST /v1/betaGroups/group-invalid/relationships/builds {"data":[{"type":"builds","id":""},{"type":"builds"}]}',
      "GET /v1/betaGroups/group-empty/relationships/builds",
      'POST /v1/betaGroups/group-empty/relationships/builds {"data":[{"type":"builds","id":"build-new"}]}',
      "GET /v1/betaGroups/group-mixed/relationships/builds",
      'POST /v1/betaGroups/group-mixed/relationships/builds {"data":[{"type":"builds","id":"build-missing"}]}'
    ]);
  });

  it("treats already enabled TestFlight notifications as an idempotent publish result", async () => {
    const calls: string[] = [];
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async (path: string) => {
        calls.push(`GET ${path}`);
        if (path === "/v1/buildBetaDetails/build-123") {
          return {
            data: {
              type: "buildBetaDetails",
              id: "build-123",
              attributes: {
                autoNotifyEnabled: true,
                internalBuildState: "IN_BETA_TESTING"
              }
            }
          };
        }
        throw new Error(`unexpected GET ${path}`);
      },
      request: async (input) => {
        calls.push(`${input.method} ${input.path} ${JSON.stringify(input.body)}`);
        throw new AppStoreConnectError({
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          retryable: true
        });
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/buildBetaNotifications",
            body: {
              data: {
                type: "buildBetaNotifications",
                relationships: { build: { data: { type: "builds", id: "build-123" } } }
              }
            }
          }
        ]
      })
    ).resolves.toEqual({
      ok: true,
      results: [
        {
          ok: true,
          skipped: true,
          path: "/v1/buildBetaNotifications",
          reason: "beta-notification-already-enabled-or-in-testing",
          buildId: "build-123",
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          autoNotifyEnabled: true,
          internalBuildState: "IN_BETA_TESTING"
        }
      ]
    });
    expect(calls).toEqual([
      'POST /v1/buildBetaNotifications {"data":{"type":"buildBetaNotifications","relationships":{"build":{"data":{"type":"builds","id":"build-123"}}}}}',
      "GET /v1/buildBetaDetails/build-123"
    ]);
  });

  it("does not swallow TestFlight notification conflicts until Apple state proves the build is available", async () => {
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async () => ({
        data: {
          type: "buildBetaDetails",
          id: "build-123",
          attributes: {
            autoNotifyEnabled: false,
            internalBuildState: "PROCESSING"
          }
        }
      }),
      request: async () => {
        throw new AppStoreConnectError({
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          retryable: true
        });
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/buildBetaNotifications",
            body: {
              data: {
                type: "buildBetaNotifications",
                relationships: { build: { data: { type: "builds", id: "build-123" } } }
              }
            }
          }
        ]
      })
    ).rejects.toMatchObject({
      name: "AppStoreConnectError",
      status: 409,
      code: "STATE_ERROR"
    });
  });

  it("does not swallow TestFlight notification conflicts without a verifiable build beta detail", async () => {
    const missingBuildClient: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async () => {
        throw new Error("unexpected GET");
      },
      request: async () => {
        throw new AppStoreConnectError({
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          retryable: true
        });
      }
    };
    await expect(
      executeTestFlightRequests({
        client: missingBuildClient,
        requests: [
          {
            method: "POST",
            path: "/v1/buildBetaNotifications",
            body: { data: { type: "buildBetaNotifications" } }
          }
        ]
      })
    ).rejects.toMatchObject({ name: "AppStoreConnectError", status: 409 });

    const failedLookupClient: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async () => {
        throw new AppStoreConnectError({
          status: 404,
          code: "NOT_FOUND",
          message: "Build beta detail not found",
          retryable: false
        });
      },
      request: async () => {
        throw new AppStoreConnectError({
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          retryable: true
        });
      }
    };
    await expect(
      executeTestFlightRequests({
        client: failedLookupClient,
        requests: [
          {
            method: "POST",
            path: "/v1/buildBetaNotifications",
            body: {
              data: {
                type: "buildBetaNotifications",
                relationships: { build: { data: { type: "builds", id: "build-123" } } }
              }
            }
          }
        ]
      })
    ).rejects.toMatchObject({ name: "AppStoreConnectError", status: 409 });
  });

  it("does not treat unrelated App Store Connect conflicts as TestFlight notification idempotency", async () => {
    const client: Parameters<typeof executeTestFlightRequests>[0]["client"] = {
      get: async () => {
        throw new Error("unexpected GET");
      },
      request: async () => {
        throw new AppStoreConnectError({
          status: 409,
          code: "STATE_ERROR",
          message: "There is a problem with the request entity",
          retryable: true
        });
      }
    };

    await expect(
      executeTestFlightRequests({
        client,
        requests: [
          {
            method: "POST",
            path: "/v1/betaBuildLocalizations",
            body: { data: { type: "betaBuildLocalizations" } }
          }
        ]
      })
    ).rejects.toMatchObject({ name: "AppStoreConnectError", status: 409 });
  });

  it("publishes requests from an on-disk ASC config", async () => {
    const dir = await makeTempDir();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const keyPath = join(dir, "AuthKey_TEST.p8");
    const configPath = join(dir, "config.json");
    await writeFile(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    await writeFile(configPath, JSON.stringify({ issuerId: "issuer", keyId: "KEY", privateKeyPath: keyPath }));

    await expect(
      publishTestFlightRequests({
        configPath,
        requests: [{ method: "POST", path: "/v1/buildBetaNotifications", body: { data: { type: "buildBetaNotifications" } } }],
        fetch: async () => new Response(null, { status: 204 }),
        now: new Date("2026-07-04T12:00:00Z")
      })
    ).resolves.toEqual({ ok: true, results: [{ ok: true }] });
  });

  it("publishes requests with global fetch when no fetch override is supplied", async () => {
    const dir = await makeTempDir();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const keyPath = join(dir, "AuthKey_TEST.p8");
    const configPath = join(dir, "config.json");
    const originalFetch = globalThis.fetch;
    await writeFile(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    await writeFile(configPath, JSON.stringify({ issuerId: "issuer", keyId: "KEY", privateKeyPath: keyPath }));
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;

    try {
      await expect(
        publishTestFlightRequests({
          configPath,
          requests: [{ method: "POST", path: "/v1/buildBetaNotifications", body: { data: { type: "buildBetaNotifications" } } }]
        })
      ).resolves.toEqual({ ok: true, results: [{ data: [] }] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
