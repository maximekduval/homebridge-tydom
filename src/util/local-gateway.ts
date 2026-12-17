import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import https from "node:https";
import { dirname } from "node:path";
import tls from "node:tls";

/**
 * Talking to the gateway directly on the LAN.
 *
 * Two things make that different from going through Delta Dore's relay, and
 * `tydom-client` handles neither:
 *
 * - The gateway serves a self-signed certificate with no host name in it, so a
 *   normal TLS verification can never succeed. The usual advice is
 *   `NODE_TLS_REJECT_UNAUTHORIZED=0`, which switches verification off for the
 *   whole Homebridge process, every other plugin and cloud account included.
 *   Here the certificate is read once, remembered, and trusted for that one
 *   address only: anything else presenting itself as the gateway is refused.
 *   The comparison is on the certificate's SHA-256 fingerprint, not on a chain
 *   of trust, so a gateway whose certificate has expired (its dates are those
 *   of the factory, and nobody renews them) is still recognised.
 * - The first request of the login, a plain `GET`, is never answered by the
 *   gateway. It does answer the same request when it carries the WebSocket
 *   upgrade headers, with the 401 and the Digest challenge the login is after.
 */

/** A certificate the plugin agreed to trust for one gateway address. */
export type PinnedCertificate = {
  /** SHA-256 of the DER certificate, as colon-separated hex. */
  fingerprint: string;
  /** The certificate itself, which doubles as the only accepted CA. */
  pem: string;
};

/** The pieces of the Digest challenge `tydom-client` needs to answer it. */
export type DigestChallenge = {
  uri: string;
  realm: string;
  nonce: string;
  qop: string;
  [field: string]: string;
};

/**
 * The code a connection fails with when the peer's certificate is not the one
 * pinned for its address. Set before any byte of the request leaves.
 */
export const CERTIFICATE_MISMATCH = "TYDOM_CERTIFICATE_MISMATCH";

/** A peer at a pinned address presented another certificate. */
export class CertificateMismatchError extends Error {
  override readonly name = "CertificateMismatchError";
  readonly code = CERTIFICATE_MISMATCH;
  constructor(host: string) {
    super(`The gateway at ${host} presented a certificate other than the one trusted for it`);
  }
}

export const isCertificateRejection = (err: unknown): boolean =>
  (err as NodeJS.ErrnoException | undefined)?.code === CERTIFICATE_MISMATCH;

/**
 * The gateway presented a certificate other than the one trusted for it.
 *
 * Either the gateway's firmware replaced its certificate, or something else on
 * the network is answering for it. The plugin cannot tell which, so it refuses
 * and says how to accept the new one.
 */
export class LocalCertificateError extends Error {
  override readonly name = "LocalCertificateError";
  readonly code = CERTIFICATE_MISMATCH;
  constructor(host: string, forgetHint: string) {
    super(
      `The gateway at ${host} no longer presents the certificate trusted for it. ` +
        `If its firmware was updated or the box was replaced, ${forgetHint}; ` +
        `otherwise something else on your network is answering for it.`,
    );
  }
}

const toPem = (der: Buffer): string =>
  `-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;

const fingerprintOf = (der: Buffer): string =>
  (createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g) ?? []).join(":");

/**
 * Read the certificate the gateway presents.
 *
 * Only the TLS handshake takes place, nothing is sent, so there is nothing to
 * leak to a peer that is not the gateway. Called once per address: the result
 * is what every later connection is held to.
 */
export const fetchGatewayCertificate = (
  host: string,
  { port = 443, timeoutMs = 8_000 }: { port?: number; timeoutMs?: number } = {},
): Promise<PinnedCertificate> =>
  new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      const der = socket.getPeerCertificate(true).raw;
      socket.destroy();
      if (!der || der.length === 0) {
        reject(new Error(`The gateway at ${host} did not present a certificate`));
        return;
      }
      resolve({ fingerprint: fingerprintOf(der), pem: toPem(der) });
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(
        new Error(
          `The gateway at ${host} did not answer the TLS handshake in ${timeoutMs / 1000}s`,
        ),
      );
    });
    socket.on("error", reject);
  });

/**
 * Refuse `socket` unless the certificate it negotiated has `fingerprint`.
 *
 * Runs ahead of every other `secureConnect` listener. Data written to a TLS
 * socket before its handshake completes is held until after those listeners,
 * so a refused socket is destroyed before the request (and the Digest answer
 * it carries) is sent.
 */
const holdToFingerprint = (socket: tls.TLSSocket, host: string, fingerprint: string): void => {
  socket.prependOnceListener("secureConnect", () => {
    const der = socket.getPeerCertificate(true)?.raw;
    if (!der || der.length === 0 || fingerprintOf(der) !== fingerprint) {
      socket.destroy(new CertificateMismatchError(host));
    }
  });
};

/**
 * Addresses whose connections are held to a pinned certificate, and the
 * fingerprint each is held to, with how many controllers asked for it.
 */
const pinnedHosts = new Map<string, { fingerprint: string; holders: number }>();
let installed = false;

const installTlsHook = (): void => {
  if (installed) {
    return;
  }
  installed = true;
  const original = tls.connect;
  const pinned = function (this: unknown, ...args: unknown[]) {
    const options = args[0];
    const target =
      options && typeof options === "object" ? (options as tls.ConnectionOptions) : undefined;
    const pin = target?.host ? pinnedHosts.get(target.host) : undefined;
    if (!target?.host || !pin) {
      return (original as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
    }
    // The chain check cannot pass (self-signed, no host name, possibly expired):
    // the fingerprint below is the check, and it is stricter.
    target.rejectUnauthorized = false;
    const socket = (original as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
    holdToFingerprint(socket, target.host, pin.fingerprint);
    return socket;
  };
  (tls as unknown as { connect: unknown }).connect = pinned;
};

/**
 * Hold every TLS connection to `host` to the certificate with `fingerprint`,
 * and leave all others alone.
 *
 * `tydom-client` opens its WebSocket itself and passes no TLS options, so the
 * only seam is `tls.connect`. The wrapper, installed once for the process, only
 * acts on options whose `host` is registered here. Each `pinHost` must be
 * matched by an `unpinHost`: two controllers pointed at the same gateway do not
 * unpin it for each other.
 */
export const pinHost = (host: string, fingerprint: string): void => {
  const current = pinnedHosts.get(host);
  pinnedHosts.set(host, { fingerprint, holders: (current?.holders ?? 0) + 1 });
  installTlsHook();
};

/**
 * Point an existing pin at another fingerprint without taking a new hold, for
 * a controller that re-reads the certificate of an address it already pinned.
 */
export const repinHost = (host: string, fingerprint: string): void => {
  const current = pinnedHosts.get(host);
  if (current) {
    current.fingerprint = fingerprint;
  } else {
    pinHost(host, fingerprint);
  }
};

/** Release one hold on `host`. The wrapper stays, and does nothing for it once none are left. */
export const unpinHost = (host: string): void => {
  const current = pinnedHosts.get(host);
  if (!current) {
    return;
  }
  if (current.holders <= 1) {
    pinnedHosts.delete(host);
  } else {
    current.holders -= 1;
  }
};

/**
 * Where a gateway's trusted certificate is kept between restarts.
 *
 * A JSON file in Homebridge's persist directory, keyed by address. Without a
 * path (tests) nothing is stored and the certificate is re-read on each start.
 */
export class CertificateStore {
  constructor(private readonly path: string | undefined) {}

  get location(): string | undefined {
    return this.path;
  }

  load(host: string): PinnedCertificate | undefined {
    const entry = this.readAll().get(host);
    return entry && typeof entry.pem === "string" && typeof entry.fingerprint === "string"
      ? entry
      : undefined;
  }

  save(host: string, certificate: PinnedCertificate): void {
    if (!this.path) {
      return;
    }
    const all = this.readAll();
    all.set(host, certificate);
    mkdirSync(dirname(this.path), { recursive: true });
    // Written beside and renamed over: a crash mid-write leaves the previous
    // file whole rather than one that `load` reads as empty.
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(Object.fromEntries(all), null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, this.path);
  }

  /**
   * Every remembered certificate, keyed by address.
   *
   * A `Map` rather than the parsed object: the address comes from the config,
   * and an address such as `__proto__` must stay a key, never reach the
   * object's prototype. A missing or unreadable file reads as empty.
   */
  private readAll(): Map<string, PinnedCertificate> {
    if (!this.path) {
      return new Map();
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? new Map(Object.entries(parsed as Record<string, PinnedCertificate>))
        : new Map();
    } catch {
      return new Map();
    }
  }
}

/** `realm="…", qop="auth", nonce="…"` into an object. Quoted or bare values. */
export const parseDigestChallenge = (header: string, uri: string): DigestChallenge => {
  // The header comes from the network: collected in a `Map` so a field named
  // `__proto__` stays a field and never reaches an object's prototype.
  const fields = new Map<string, string>();
  for (const [, key, quoted, bare] of header
    .replace(/^\s*Digest\s+/i, "")
    .matchAll(/([a-zA-Z][\w-]*)=(?:"([^"]*)"|([^,\s]*))/g)) {
    if (key) {
      fields.set(key, quoted ?? bare ?? "");
    }
  }
  return { qop: "auth", realm: "", nonce: "", ...Object.fromEntries(fields), uri };
};

/**
 * The login's first step: ask for the Digest challenge.
 *
 * A request carrying the WebSocket upgrade headers and no credentials, which
 * the gateway refuses with the challenge. Nothing secret is sent. The request is
 * held to `fingerprint`, so a stand-in for the gateway is turned away here, and
 * the caller can report it for what it is.
 */
export const fetchDigestChallenge = ({
  host,
  uri,
  fingerprint,
  userAgent,
  port = 443,
  timeoutMs = 10_000,
}: {
  host: string;
  uri: string;
  fingerprint: string;
  userAgent: string;
  port?: number;
  timeoutMs?: number;
}): Promise<DigestChallenge> =>
  new Promise((resolve, reject) => {
    const request = https.request({
      host,
      port,
      path: uri,
      method: "GET",
      agent: false,
      timeout: timeoutMs,
      // Checked by fingerprint as soon as the socket exists, see below.
      rejectUnauthorized: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "User-Agent": userAgent,
      },
    });
    request.on("socket", (socket) => {
      holdToFingerprint(socket as tls.TLSSocket, host, fingerprint);
    });
    request.on("response", (response) => {
      response.resume();
      const header = response.headers["www-authenticate"];
      if (response.statusCode === 401 && typeof header === "string") {
        resolve(parseDigestChallenge(header, uri));
      } else {
        reject(
          new Error(`Unexpected answer from the gateway at ${host}: HTTP ${response.statusCode}`),
        );
      }
      request.destroy();
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error(`The gateway at ${host} opened a WebSocket without credentials`));
    });
    request.on("timeout", () => {
      request.destroy(new Error(`The gateway at ${host} did not answer in ${timeoutMs / 1000}s`));
    });
    request.on("error", reject);
    request.end();
  });

/**
 * The parts of a `tydom-client` instance the local login relies on.
 *
 * None of them is public API: `client` holds the login's first step, which
 * `connect()` awaits before opening the WebSocket, and `config.userAgent` is
 * what the library sends. `tydom-client` is pinned to an exact version and a
 * contract test runs the real library against this shape, so a release that
 * moves them fails CI instead of silently sending every local login to the
 * request the gateway does not answer.
 */
type TTydomClientInternals = {
  client?: { login?: unknown };
  config?: { userAgent?: unknown };
};

/**
 * Replace the first step of `client`'s login with `login`.
 *
 * Returns `false`, changing nothing, when the instance does not have the shape
 * this relies on: the caller then knows the local address cannot be used with
 * this version of the library, rather than finding out from a timeout.
 */
export const installLocalLogin = (
  client: object,
  login: (userAgent: string) => Promise<DigestChallenge>,
): boolean => {
  const internals = client as TTydomClientInternals;
  if (!internals.client || typeof internals.client.login !== "function") {
    return false;
  }
  const userAgent =
    typeof internals.config?.userAgent === "string" ? internals.config.userAgent : "";
  internals.client = { login: () => login(userAgent) };
  return true;
};
