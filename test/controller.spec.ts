import type { Logging } from "homebridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import TydomController, {
  CONNECT_TIMEOUT_MS,
  LOCAL_CONNECT_TIMEOUT_MS,
  RECONNECT_MAX_DELAY_MS,
  reconnectDelay,
  type TydomClientFactory,
} from "../src/controller.js";
import type { TydomPlatformConfig } from "../src/platform.js";
import type { TydomAccessoryContext } from "../src/typings/tydom.js";
import weather from "./fixtures/weather-endpoint.json" with { type: "json" };

/**
 * Stand a controller up without a socket.
 *
 * `createTydomClient` only builds closures, so constructing the real client
 * opens nothing. Its four network methods are replaced and its events are
 * driven by hand, which is what lets the reconnection paths — the ones with no
 * coverage at all until now — be exercised deterministically.
 */
const createController = (
  clientFactory?: TydomClientFactory,
  overrides: Partial<TydomPlatformConfig> = {},
) => {
  const messages: string[] = [];
  const log = ((message: string) => messages.push(message)) as unknown as Logging;
  log.info = (message: string) => messages.push(`info: ${message}`);
  log.warn = (message: string) => messages.push(`warn: ${message}`);
  log.error = (message: string) => messages.push(`error: ${message}`);
  log.debug = (message: string) => messages.push(`debug: ${message}`);
  log.success = (message: string) => messages.push(`success: ${message}`);

  const config = {
    hostname: "mediation.tydom.com",
    username: "001A25123456",
    password: "s3cret",
    email: undefined,
    locale: "fr",
    refreshIntervalMs: 60_000,
    staleAfterMs: 0,
    settings: {},
    webhooks: [],
    includedDevices: [],
    excludedDevices: [],
    includedCategories: [],
    excludedCategories: [],
    debug: false,
    ...overrides,
  } as unknown as TydomPlatformConfig;

  if (clientFactory) {
    return { controller: new TydomController(log, config, clientFactory), messages, calls: [] };
  }
  const controller = new TydomController(log, config);
  const calls: string[] = [];
  const client = controller.client as unknown as Record<string, unknown>;
  client["connect"] = async () => {
    calls.push("connect");
    emitClient(controller, "connect");
  };
  client["get"] = async (uri: string) => {
    calls.push(`get ${uri}`);
    return {};
  };
  client["post"] = async (uri: string) => {
    calls.push(`post ${uri}`);
    return {};
  };
  client["close"] = () => {
    calls.push("close");
  };

  return { controller, messages, calls };
};

/** Drive the client's own event, as `tydom-client` would on a socket change. */
const emitClient = (controller: TydomController, event: string): void => {
  (controller.client as unknown as { emit: (name: string) => void }).emit(event);
};

describe("TydomController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("connection state", () => {
    it("tracks the client's socket events", () => {
      const { controller } = createController();
      expect(controller.isConnected).toBe(false);
      emitClient(controller, "connect");
      expect(controller.isConnected).toBe(true);
      emitClient(controller, "disconnect");
      expect(controller.isConnected).toBe(false);
      controller.dispose();
    });
  });

  describe("resync after reconnection", () => {
    it("does not resync on the first connection", async () => {
      // The socket coming up for the first time is not a reconnection: the
      // caller is about to scan, which syncs everything anyway.
      const { controller, calls } = createController();
      emitClient(controller, "connect");
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toEqual([]);
      controller.dispose();
    });
  });

  describe("dispose", () => {
    it("does not let a post-dispose refresh keep the process alive", async () => {
      const { controller, calls } = createController();
      await reachFirstConnectionFor(controller);
      controller.dispose();
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(calls).toEqual([]);
    });

    it("is idempotent", async () => {
      const { controller, calls } = createController();
      await reachFirstConnectionFor(controller);
      controller.dispose();
      controller.dispose();
      expect(calls.filter((call) => call === "close")).toHaveLength(2);
    });
  });

  describe("scan", () => {
    /** One alarm panel, as the four discovery endpoints describe it. */
    const responses: Record<string, unknown> = {
      "/configs/file": {
        endpoints: [
          {
            id_device: 7,
            id_endpoint: 7,
            name: "Alarme",
            first_usage: "alarm",
            last_usage: "alarm",
            picto: "p",
          },
        ],
        groups: [],
      },
      "/groups/file": { groups: [] },
      "/devices/meta": [
        {
          id: 7,
          endpoints: [
            {
              id: 7,
              error: 0,
              metadata: [{ name: "alarmMode", permission: "r", type: "string" }],
            },
          ],
        },
      ],
      "/devices/cmeta": [
        {
          id: 7,
          endpoints: [
            {
              id: 7,
              error: 0,
              cmetadata: [
                {
                  name: "alarmCmd",
                  permission: "w",
                  parameters: [{ name: "value", type: "string", enum_values: ["ON", "PANIC"] }],
                },
              ],
            },
          ],
        },
      ],
    };

    it("hands each device's commands to its accessory", async () => {
      // Discovery found them all along; it was the context the controller
      // built that left them out, so in production no panel ever offered PANIC
      // or FORCED_ON, while every accessory test, which sets the context
      // directly, passed.
      const { controller } = createController();
      (controller.client as unknown as Record<string, unknown>)["get"] = async (uri: string) =>
        responses[uri];
      const contexts: TydomAccessoryContext[] = [];
      controller.on("device", (context: TydomAccessoryContext) => contexts.push(context));

      await controller.scan();
      controller.dispose();

      const panel = contexts.find((context) => context.deviceType === "alarm");
      expect(panel?.commands?.map(({ name }) => name)).toEqual(["alarmCmd"]);
    });

    describe("the gateway's weather source", () => {
      const WEATHER_ID = 1700000001;
      const scanWeather = async (settings: Record<string, { name?: string }> = {}) => {
        const { controller } = createController();
        (controller.config as { settings: unknown }).settings = settings;
        (controller.client as unknown as Record<string, unknown>)["get"] = async (uri: string) =>
          (weather as Record<string, unknown>)[uri];
        const contexts: TydomAccessoryContext[] = [];
        controller.on("device", (context: TydomAccessoryContext) => contexts.push(context));
        await controller.scan();
        controller.dispose();
        return { contexts, scan: controller.lastScan };
      };

      it("is announced as a temperature sensor named after what it measures", async () => {
        // The gateway calls it `Invisible 1`, which would be the tile's name.
        const { contexts, scan } = await scanWeather();
        expect(contexts).toHaveLength(1);
        expect(contexts[0]).toMatchObject({
          deviceType: "temperature-sensor",
          deviceId: WEATHER_ID,
          name: "Météo extérieure",
        });
        expect(scan).toEqual({ total: 1, skipped: [] });
      });

      it("keeps a name the user chose", async () => {
        const { contexts } = await scanWeather({ [WEATHER_ID]: { name: "Dehors" } });
        expect(contexts[0]?.name).toBe("Dehors");
      });
    });
  });
});

/** Shared by the dispose block; kept out of it so both describes can use it. */
async function reachFirstConnectionFor(controller: TydomController): Promise<void> {
  const connecting = controller.connect();
  await vi.advanceTimersByTimeAsync(300);
  await connecting;
}

/**
 * A `tydom-client` stand-in whose `connect` is decided by the test, and which
 * emits `connect` on success as the real one does.
 */
class FakeClient extends EventEmitter {
  closed = false;
  /** The login step `tydom-client` keeps in a private field, which the local login replaces. */
  readonly originalLogin = async () => ({});
  client: { login: unknown } = { login: this.originalLogin };
  config = { userAgent: "fake-agent" };
  constructor(private readonly behaviour: () => "ok" | "fail" | "hang") {
    super();
  }

  async connect(): Promise<void> {
    const outcome = this.behaviour();
    if (outcome === "hang") {
      return new Promise<void>(() => undefined);
    }
    if (outcome === "fail") {
      throw new Error("connect ECONNREFUSED");
    }
    this.emit("connect");
  }

  async get(): Promise<unknown> {
    return {};
  }

  async post(): Promise<unknown> {
    return {};
  }

  close(): void {
    this.closed = true;
  }
}

const fakeClients = (behaviour: () => "ok" | "fail" | "hang") => {
  const clients: FakeClient[] = [];
  const factory = (() => {
    const client = new FakeClient(behaviour);
    clients.push(client);
    return client;
  }) as unknown as TydomClientFactory;
  return { clients, factory };
};

describe("reconnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps the backoff at a minute", () => {
    const noJitter = () => 0;
    expect(reconnectDelay(0, noJitter)).toBe(2_000);
    expect(reconnectDelay(1, noJitter)).toBe(4_000);
    expect(reconnectDelay(5, noJitter)).toBe(RECONNECT_MAX_DELAY_MS);
    expect(reconnectDelay(1_000, noJitter)).toBe(RECONNECT_MAX_DELAY_MS);
  });

  it("reconnects after a drop, and keeps trying through a long outage", async () => {
    let outcome: "ok" | "fail" = "ok";
    let attempts = 0;
    const { clients, factory } = fakeClients(() => {
      attempts += 1;
      return outcome;
    });
    const { controller, messages } = createController(factory);
    await reachFirstConnectionFor(controller);
    expect(controller.isConnected).toBe(true);

    outcome = "fail";
    attempts = 0;
    clients.at(-1)!.emit("disconnect");
    expect(controller.isConnected).toBe(false);

    // Two hours of outage: tydom-client's own backoff would be waiting for
    // days by then. Capped at a minute, that is over a hundred attempts.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(attempts).toBeGreaterThan(100);
    expect(messages.filter((m) => m.includes("still unreachable"))).toHaveLength(1);

    outcome = "ok";
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS + 1_000);
    expect(controller.isConnected).toBe(true);
    expect(messages.some((m) => m.includes("reachable again"))).toBe(true);
    controller.dispose();
  });

  it("abandons a hung attempt and starts over with a fresh client", async () => {
    let outcome: "ok" | "hang" = "ok";
    const { clients, factory } = fakeClients(() => outcome);
    const { controller } = createController(factory);
    await reachFirstConnectionFor(controller);
    const before = clients.length;

    outcome = "hang";
    clients.at(-1)!.emit("disconnect");
    await vi.advanceTimersByTimeAsync(5_000 + CONNECT_TIMEOUT_MS);
    // One replacement for the original drop and another for the hung attempt.
    expect(clients.length).toBeGreaterThan(before + 1);
    expect(clients[before]!.closed).toBe(true);

    outcome = "ok";
    await vi.advanceTimersByTimeAsync(10 * CONNECT_TIMEOUT_MS);
    expect(controller.isConnected).toBe(true);
    controller.dispose();
  });

  it("retries a timed-out resync even before the socket emits disconnect", async () => {
    const { clients, factory } = fakeClients(() => "ok");
    const { controller, messages } = createController(factory);
    await reachFirstConnectionFor(controller);

    clients.at(-1)!.emit("disconnect");
    const failing = clients.at(-1)!;
    vi.spyOn(failing, "post").mockRejectedValueOnce(new Error("Request timed out after 5000ms"));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(failing.closed).toBe(true);
    expect(controller.isConnected).toBe(false);
    expect(messages.some((message) => message.includes("state re-synced"))).toBe(false);

    failing.emit("disconnect");
    const refresh = vi.spyOn(clients.at(-1)!, "post");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.isConnected).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(messages.filter((message) => message.includes("state re-synced"))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("skips resync on a socket that drops before the first ping", async () => {
    const { clients, factory } = fakeClients(() => "ok");
    const { controller } = createController(factory);
    await reachFirstConnectionFor(controller);
    clients.at(-1)!.emit("disconnect");

    const dropping = clients.at(-1)!;
    const ping = vi.spyOn(dropping, "get");
    dropping.once("connect", () => dropping.emit("disconnect"));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ping).not.toHaveBeenCalled();
    expect(controller.isConnected).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.isConnected).toBe(true);
    controller.dispose();
  });

  it("does not resume resync after shutdown during the opening wait", async () => {
    const { clients, factory } = fakeClients(() => "ok");
    const { controller } = createController(factory);
    await reachFirstConnectionFor(controller);
    clients.at(-1)!.emit("disconnect");

    const client = clients.at(-1)!;
    const ping = vi.spyOn(client, "get");
    client.once("connect", () => controller.dispose());
    await vi.advanceTimersByTimeAsync(180_000);

    expect(ping).not.toHaveBeenCalled();
    expect(controller.isConnected).toBe(false);
  });

  it("closes a handshake that finishes after shutdown", async () => {
    const { clients, factory } = fakeClients(() => "ok");
    const { controller } = createController(factory);
    await reachFirstConnectionFor(controller);
    clients.at(-1)!.emit("disconnect");

    const client = clients.at(-1)!;
    vi.spyOn(client, "connect").mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      client.emit("connect");
    });
    const close = vi.spyOn(client, "close");
    await vi.advanceTimersByTimeAsync(3_000);
    controller.dispose();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(close).toHaveBeenCalledTimes(2);
    expect(controller.isConnected).toBe(false);
  });

  it("does not reconnect once disposed", async () => {
    let attempts = 0;
    const { clients, factory } = fakeClients(() => {
      attempts += 1;
      return "ok";
    });
    const { controller } = createController(factory);
    await reachFirstConnectionFor(controller);
    attempts = 0;

    controller.dispose();
    clients.at(-1)!.emit("disconnect");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(attempts).toBe(0);
  });

  it("leaves the first connection to the caller", async () => {
    let attempts = 0;
    const { clients, factory } = fakeClients(() => {
      attempts += 1;
      return "ok";
    });
    const { controller } = createController(factory);
    clients.at(-1)!.emit("disconnect");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(attempts).toBe(0);
    controller.dispose();
  });
});

const RELAY = "mediation.tydom.com";
const LOCAL = "192.168.1.42";
/** What parseConfig hands over with `localHostname`; never parsed by the controller. */
const LOCAL_CERTIFICATE = { fingerprint: "AA:BB", pem: "test certificate" };

/** Like `fakeClients`, but the outcome depends on which address the client was built for. */
const fakeClientsByHost = (behaviour: (hostname: string) => "ok" | "fail" | "hang") => {
  const clients: FakeClient[] = [];
  const hostnames: string[] = [];
  const factory = ((options: { hostname: string }) => {
    hostnames.push(options.hostname);
    const client = new FakeClient(() => behaviour(options.hostname));
    clients.push(client);
    return client;
  }) as unknown as TydomClientFactory;
  return { clients, hostnames, factory };
};

describe("local address and relay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts with the preferred address, the relay alone being the default", () => {
    const local = fakeClientsByHost(() => "ok");
    createController(local.factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
      preferLocal: true,
    }).controller.dispose();
    const relayFirst = fakeClientsByHost(() => "ok");
    createController(relayFirst.factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
      preferLocal: false,
    }).controller.dispose();
    const relayOnly = fakeClientsByHost(() => "ok");
    createController(relayOnly.factory).controller.dispose();

    expect(local.hostnames).toEqual([LOCAL]);
    expect(relayFirst.hostnames).toEqual([RELAY]);
    expect(relayOnly.hostnames).toEqual([RELAY]);
  });

  it("gives the local login to local clients only", () => {
    const local = fakeClientsByHost(() => "ok");
    createController(local.factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    }).controller.dispose();
    const relay = fakeClientsByHost(() => "ok");
    createController(relay.factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
      preferLocal: false,
    }).controller.dispose();

    const [localClient] = local.clients;
    const [relayClient] = relay.clients;
    expect(typeof localClient?.client.login).toBe("function");
    expect(localClient?.client.login).not.toBe(localClient?.originalLogin);
    expect(relayClient?.client.login).toBe(relayClient?.originalLogin);
  });

  it("uses the relay alone, and says why, when tydom-client lacks the login step it replaces", () => {
    const hostnames: string[] = [];
    const factory = ((options: { hostname: string }) => {
      hostnames.push(options.hostname);
      const client = new FakeClient(() => "ok");
      (client as unknown as { client: unknown }).client = undefined;
      return client;
    }) as unknown as TydomClientFactory;
    const { controller, messages } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });

    expect(hostnames).toEqual([LOCAL, RELAY]);
    expect(messages.filter((m) => m.includes("cannot be used with this version"))).toHaveLength(1);
    controller.dispose();
  });

  it("moves to the relay when the first attempt on the local address fails", async () => {
    const { hostnames, factory } = fakeClientsByHost((host) => (host === LOCAL ? "fail" : "ok"));
    const { controller, messages } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });

    await expect(controller.connect()).rejects.toThrow("ECONNREFUSED");
    await reachFirstConnectionFor(controller);

    expect(hostnames).toEqual([LOCAL, RELAY]);
    expect(controller.isConnected).toBe(true);
    expect(messages.filter((m) => m.includes("cannot be reached, using"))).toHaveLength(1);
    controller.dispose();
  });

  it("abandons a silent local address after ten seconds, not thirty", async () => {
    const { hostnames, factory } = fakeClientsByHost((host) => (host === LOCAL ? "hang" : "ok"));
    const { controller } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });

    const connecting = controller.connect().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(LOCAL_CONNECT_TIMEOUT_MS);
    expect(String(await connecting)).toContain(
      `timed out after ${LOCAL_CONNECT_TIMEOUT_MS / 1000}s`,
    );

    expect(hostnames).toEqual([LOCAL, RELAY]);
    controller.dispose();
  });

  it("goes back to the preferred address first when a working connection drops", async () => {
    let local: "ok" | "fail" = "fail";
    const { clients, hostnames, factory } = fakeClientsByHost((host) =>
      host === LOCAL ? local : "ok",
    );
    const { controller, messages } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });
    await expect(controller.connect()).rejects.toThrow("ECONNREFUSED");
    await reachFirstConnectionFor(controller);
    hostnames.length = 0;

    // The relay drops, and the local address is back: it is tried first.
    local = "ok";
    clients.at(-1)!.emit("disconnect");
    expect(hostnames).toEqual([LOCAL]);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(controller.isConnected).toBe(true);
    expect(hostnames).toEqual([LOCAL]);
    expect(messages.some((m) => m.includes(`hostname='${LOCAL}'`) || m.includes(LOCAL))).toBe(true);
    controller.dispose();
  });

  it("tries the other address straight away after a failed attempt", async () => {
    let local: "ok" | "fail" = "ok";
    const { clients, hostnames, factory } = fakeClientsByHost((host) =>
      host === LOCAL ? local : "ok",
    );
    const { controller, messages } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });
    await reachFirstConnectionFor(controller);
    hostnames.length = 0;

    local = "fail";
    clients.at(-1)!.emit("disconnect");
    // Two seconds before the first attempt and two more before the second: the
    // relay is reached in a handful of seconds, not after a minute's backoff.
    await vi.advanceTimersByTimeAsync(7_000);

    expect(hostnames).toEqual([LOCAL, RELAY]);
    expect(controller.isConnected).toBe(true);
    expect(messages.filter((m) => m.includes("cannot be reached, using"))).toHaveLength(1);
    controller.dispose();
  });

  it("alternates through a long outage, warns once naming both, and recovers", async () => {
    let down = false;
    const { clients, hostnames, factory } = fakeClientsByHost(() => (down ? "fail" : "ok"));
    const { controller, messages } = createController(factory, {
      localHostname: LOCAL,
      localCertificate: LOCAL_CERTIFICATE,
    });
    await reachFirstConnectionFor(controller);
    hostnames.length = 0;

    down = true;
    clients.at(-1)!.emit("disconnect");
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);

    expect(hostnames.filter((host) => host === LOCAL).length).toBeGreaterThan(50);
    expect(hostnames.filter((host) => host === RELAY).length).toBeGreaterThan(50);
    const unreachable = messages.filter((m) => m.includes("still unreachable"));
    expect(unreachable).toHaveLength(1);
    expect(unreachable[0]).toContain(LOCAL);
    expect(unreachable[0]).toContain(RELAY);

    down = false;
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS + 1_000);
    expect(controller.isConnected).toBe(true);
    expect(messages.some((m) => m.includes("reachable again"))).toBe(true);
    controller.dispose();
  });
});
