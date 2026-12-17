import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
 * The gateway presented a certificate other than the one trusted for it.
 *
 * Either the gateway's firmware replaced its certificate, or something else on
 * the network is answering for it. The plugin cannot tell which, so it refuses
 * and says how to accept the new one.
 */
export class LocalCertificateError extends Error {
  override readonly name = "LocalCertificateError";
  constructor(host: string, forgetHint: string) {
    super(
      `The gateway at ${host} no longer presents the certificate trusted for it. ` +
        `If its firmware was updated or the box was replaced, ${forgetHint}; ` +
        `otherwise something else on your network is answering for it.`,
    );
  }
}

/** TLS error codes that mean "not the certificate we pinned". */
const CERTIFICATE_REJECTED = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_SIGNATURE_FAILURE",
]);

export const isCertificateRejection = (err: unknown): boolean =>
  typeof (err as NodeJS.ErrnoException | undefined)?.code === "string" &&
  CERTIFICATE_REJECTED.has((err as NodeJS.ErrnoException).code as string);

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
 * Addresses whose connections are held to a pinned certificate, and the
 * certificate each is held to.
 */
const pinnedHosts = new Map<string, string>();
let installed = false;

/**
 * Hold every TLS connection to `host` to `pem`, and leave all others alone.
 *
 * `tydom-client` opens its WebSocket itself and passes no TLS options, so the
 * only seam is `tls.connect`. The wrapper only acts on options whose `host` is
 * registered here: it trusts that certificate as the sole CA and skips the host
 * name check (the certificate carries none). A different certificate fails the
 * handshake with `DEPTH_ZERO_SELF_SIGNED_CERT`, before any data is sent.
 */
export const pinHost = (host: string, pem: string): void => {
  pinnedHosts.set(host, pem);
  if (installed) {
    return;
  }
  installed = true;
  const original = tls.connect;
  const pinned = function (this: unknown, ...args: unknown[]) {
    const options = args[0];
    if (options && typeof options === "object") {
      const target = options as tls.ConnectionOptions;
      const trusted = target.host ? pinnedHosts.get(target.host) : undefined;
      if (trusted) {
        target.ca = trusted;
        target.rejectUnauthorized = true;
        target.checkServerIdentity = () => undefined;
      }
    }
    return (original as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
  };
  (tls as unknown as { connect: unknown }).connect = pinned;
};

/** Stop holding `host` to a certificate. The wrapper stays, and does nothing. */
export const unpinHost = (host: string): void => {
  pinnedHosts.delete(host);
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
    if (!this.path) {
      return undefined;
    }
    try {
      const all = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, PinnedCertificate>;
      const entry = all[host];
      return entry && typeof entry.pem === "string" && typeof entry.fingerprint === "string"
        ? entry
        : undefined;
    } catch {
      return undefined;
    }
  }

  save(host: string, certificate: PinnedCertificate): void {
    if (!this.path) {
      return;
    }
    let all: Record<string, PinnedCertificate> = {};
    try {
      all = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, PinnedCertificate>;
    } catch {
      // No file yet, or one that is not ours to keep: start a fresh one.
    }
    all[host] = certificate;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  }
}

/** `realm="…", qop="auth", nonce="…"` into an object. Quoted or bare values. */
export const parseDigestChallenge = (header: string, uri: string): DigestChallenge => {
  const fields: Record<string, string> = {};
  for (const [, key, quoted, bare] of header
    .replace(/^\s*Digest\s+/i, "")
    .matchAll(/([a-zA-Z][\w-]*)=(?:"([^"]*)"|([^,\s]*))/g)) {
    if (key) {
      fields[key] = quoted ?? bare ?? "";
    }
  }
  return { qop: "auth", realm: "", nonce: "", ...fields, uri };
};

/**
 * The login's first step: ask for the Digest challenge.
 *
 * A request carrying the WebSocket upgrade headers and no credentials, which
 * the gateway refuses with the challenge. Nothing secret is sent. The request is
 * held to `pem`, so a stand-in for the gateway is turned away here, and the
 * caller can report it for what it is.
 */
export const fetchDigestChallenge = ({
  host,
  uri,
  pem,
  userAgent,
  port = 443,
  timeoutMs = 10_000,
}: {
  host: string;
  uri: string;
  pem: string;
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
      ca: pem,
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "User-Agent": userAgent,
      },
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
