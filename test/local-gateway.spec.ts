import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createClient as createTydomClient } from "tydom-client";
import {
  CERTIFICATE_MISMATCH,
  CertificateStore,
  fetchDigestChallenge,
  fetchGatewayCertificate,
  installLocalLogin,
  isCertificateRejection,
  parseDigestChallenge,
  pinHost,
  unpinHost,
} from "../src/util/local-gateway.js";

/**
 * A throwaway self-signed certificate, made the way the gateway's is: no host
 * name in it, so a normal verification can never accept it. Skipped where
 * `openssl` is not installed rather than shipping a private key as a fixture.
 */
const workdir = mkdtempSync(join(tmpdir(), "tydom-local-"));
const makeCertificate = (name: string): { key: string; cert: string } | undefined => {
  const keyFile = join(workdir, `${name}.key`);
  const certFile = join(workdir, `${name}.crt`);
  const result = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile].concat([
      "-subj",
      "/CN=Tydom/O=Delta Dore",
      "-days",
      "2",
    ]),
    { stdio: "ignore" },
  );
  return result.status === 0
    ? { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8") }
    : undefined;
};

/**
 * A self-signed certificate whose validity ended in 2021, like a gateway whose
 * factory certificate nobody renewed. `openssl req` cannot backdate, `openssl
 * ca` can.
 */
const makeExpiredCertificate = (): { key: string; cert: string } | undefined => {
  const dir = join(workdir, "expired");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.txt"), "");
  writeFileSync(join(dir, "serial"), "01\n");
  writeFileSync(
    join(dir, "ca.cnf"),
    [
      "[ca]",
      "default_ca=d",
      "[d]",
      "database=index.txt",
      "new_certs_dir=.",
      "serial=serial",
      "default_md=sha256",
      "policy=p",
      "[p]",
      "commonName=supplied",
    ].join("\n"),
  );
  const run = (args: string[]) => spawnSync("openssl", args, { cwd: dir, stdio: "ignore" }).status;
  const ok =
    run(
      ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "r.csr"].concat([
        "-subj",
        "/CN=Tydom",
      ]),
    ) === 0 &&
    run(
      [
        "ca",
        "-batch",
        "-config",
        "ca.cnf",
        "-selfsign",
        "-keyfile",
        "k.pem",
        "-in",
        "r.csr",
        "-out",
        "c.pem",
      ].concat(["-startdate", "20200101000000Z", "-enddate", "20210101000000Z", "-notext"]),
    ) === 0;
  return ok
    ? {
        key: readFileSync(join(dir, "k.pem"), "utf8"),
        cert: readFileSync(join(dir, "c.pem"), "utf8"),
      }
    : undefined;
};

const gateway = makeCertificate("gateway");
const stranger = makeCertificate("stranger");
const expired = makeExpiredCertificate();
const fingerprintOfPem = (pem: string): string => new X509Certificate(pem).fingerprint256;
const CHALLENGE = 'Digest realm="Protected Area", qop="auth", nonce="abc123", opaque="xyz"';

describe.skipIf(!gateway || !stranger)("local gateway TLS", () => {
  const requests: Record<string, string | string[] | undefined>[] = [];
  const server = https.createServer({ key: gateway?.key, cert: gateway?.cert }, (req, res) => {
    requests.push(req.headers);
    res.writeHead(401, { "WWW-Authenticate": CHALLENGE });
    res.end();
  });
  let port = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(workdir, { recursive: true, force: true });
  });
  afterEach(() => {
    unpinHost("127.0.0.1");
    requests.length = 0;
  });

  const get = (host: string) =>
    new Promise<number>((resolve, reject) => {
      https
        .get({ host, port, family: 4, path: "/", agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });

  it("reads the certificate the gateway presents, and fingerprints it", async () => {
    const certificate = await fetchGatewayCertificate("127.0.0.1", { port });
    expect(new X509Certificate(certificate.pem).fingerprint256).toBe(certificate.fingerprint);
    expect(certificate.fingerprint).toBe(new X509Certificate(gateway!.cert).fingerprint256);
  });

  it("answers the login's first step with the Digest challenge, sending no credentials", async () => {
    const { fingerprint } = await fetchGatewayCertificate("127.0.0.1", { port });
    const challenge = await fetchDigestChallenge({
      host: "127.0.0.1",
      port,
      uri: "/mediation/client?mac=001A25123456&appli=1",
      fingerprint,
      userAgent: "test-agent",
    });
    expect(challenge).toMatchObject({
      realm: "Protected Area",
      qop: "auth",
      nonce: "abc123",
      uri: "/mediation/client?mac=001A25123456&appli=1",
    });
    const [sent] = requests;
    expect(sent?.["upgrade"]).toBe("websocket");
    expect(sent?.["authorization"]).toBeUndefined();
    expect(sent?.["user-agent"]).toBe("test-agent");
  });

  it("refuses a certificate other than the one trusted", async () => {
    const error = await fetchDigestChallenge({
      host: "127.0.0.1",
      port,
      uri: "/mediation/client",
      fingerprint: fingerprintOfPem(stranger!.cert),
      userAgent: "test-agent",
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(isCertificateRejection(error)).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("holds connections to a pinned address to its certificate, and only that address", async () => {
    // Plain `https.get`, as `ws` does it: no TLS options of its own.
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });

    pinHost("127.0.0.1", fingerprintOfPem(gateway!.cert));
    await expect(get("127.0.0.1")).resolves.toBe(401);
    // Another name for the same machine is not the pinned address: still verified.
    await expect(get("localhost")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    unpinHost("127.0.0.1");

    requests.length = 0;
    pinHost("127.0.0.1", fingerprintOfPem(stranger!.cert));
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: CERTIFICATE_MISMATCH });
    expect(requests).toHaveLength(0);

    unpinHost("127.0.0.1");
    await expect(get("127.0.0.1")).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });

  it("keeps a pin while another holder still needs it", async () => {
    const fingerprint = fingerprintOfPem(gateway!.cert);
    pinHost("127.0.0.1", fingerprint);
    pinHost("127.0.0.1", fingerprint);
    unpinHost("127.0.0.1");
    await expect(get("127.0.0.1")).resolves.toBe(401);
  });
});

describe.skipIf(!expired)("local gateway with an expired certificate", () => {
  const server = https.createServer({ key: expired?.key, cert: expired?.cert }, (_req, res) => {
    res.writeHead(401, { "WWW-Authenticate": CHALLENGE });
    res.end();
  });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());
  afterEach(() => unpinHost("127.0.0.1"));

  it("recognises it by its fingerprint, which a certificate authority check would refuse", async () => {
    const { fingerprint } = await fetchGatewayCertificate("127.0.0.1", { port });
    await expect(
      fetchDigestChallenge({
        host: "127.0.0.1",
        port,
        uri: "/mediation/client",
        fingerprint,
        userAgent: "t",
      }),
    ).resolves.toMatchObject({ realm: "Protected Area" });

    pinHost("127.0.0.1", fingerprint);
    const status = await new Promise<number>((resolve, reject) => {
      https
        .get({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });
    expect(status).toBe(401);
  });
});

/**
 * The local login replaces a field `tydom-client` does not expose. This runs
 * the real library, so a release that renames the field or stops awaiting it
 * fails here rather than at a user's, as a local address that never connects.
 */
describe("tydom-client contract", () => {
  const build = () =>
    createTydomClient({
      username: "001A25123456",
      password: "unused",
      hostname: "192.0.2.1",
      retryOnClose: false,
      closeOnExit: false,
    });

  it("lets the local login replace the first step of connect()", async () => {
    const client = build();
    const seen: string[] = [];
    const installed = installLocalLogin(client, async (userAgent) => {
      seen.push(userAgent);
      throw new Error("sentinel: local login reached");
    });
    expect(installed).toBe(true);
    await expect(client.connect()).rejects.toThrow("sentinel: local login reached");
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe("");
  });

  it("refuses an instance without the expected login step, and leaves it alone", () => {
    const unrelated = { client: {} };
    expect(
      installLocalLogin(unrelated, async () => ({ uri: "", realm: "", nonce: "", qop: "" })),
    ).toBe(false);
    expect(unrelated).toEqual({ client: {} });
  });
});

describe("parseDigestChallenge", () => {
  it("reads quoted and bare values, and keeps the uri it was asked for", () => {
    expect(parseDigestChallenge(`${CHALLENGE}, algorithm=MD5, stale=false`, "/x")).toEqual({
      realm: "Protected Area",
      qop: "auth",
      nonce: "abc123",
      opaque: "xyz",
      algorithm: "MD5",
      stale: "false",
      uri: "/x",
    });
  });

  it("keeps a field named like a prototype property as a plain field", () => {
    const challenge = parseDigestChallenge('Digest realm="r", nonce="n", __proto__="x"', "/u");
    expect(Object.getPrototypeOf(challenge)).toBe(Object.prototype);
    expect(challenge).toMatchObject({ realm: "r", nonce: "n", uri: "/u" });
  });

  it("falls back to qop=auth when the challenge names none", () => {
    expect(parseDigestChallenge('Digest realm="r", nonce="n"', "/x").qop).toBe("auth");
  });
});

describe("CertificateStore", () => {
  it("keeps an address named like a prototype property as a plain key", () => {
    const dir = mkdtempSync(join(tmpdir(), "tydom-store-"));
    const path = join(dir, "certs.json");
    new CertificateStore(path).save("__proto__", { fingerprint: "AA", pem: "pem" });
    expect(new CertificateStore(path).load("__proto__")).toEqual({ fingerprint: "AA", pem: "pem" });
    expect(({} as Record<string, unknown>)["fingerprint"]).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves no temporary file behind once written", () => {
    const dir = mkdtempSync(join(tmpdir(), "tydom-store-"));
    const store = new CertificateStore(join(dir, "certs.json"));
    store.save("192.168.1.42", { fingerprint: "AA", pem: "pem" });
    expect(readdirSync(dir)).toEqual(["certs.json"]);
    rmSync(dir, { recursive: true, force: true });
  });

  const dir = mkdtempSync(join(tmpdir(), "tydom-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("remembers a certificate per address across instances", () => {
    const path = join(dir, "nested", "certs.json");
    new CertificateStore(path).save("192.168.1.42", { fingerprint: "AA:BB", pem: "PEM-1" });
    new CertificateStore(path).save("192.168.1.64", { fingerprint: "CC:DD", pem: "PEM-2" });
    const store = new CertificateStore(path);
    expect(store.load("192.168.1.42")).toEqual({ fingerprint: "AA:BB", pem: "PEM-1" });
    expect(store.load("192.168.1.64")).toEqual({ fingerprint: "CC:DD", pem: "PEM-2" });
    expect(store.load("10.0.0.1")).toBeUndefined();
  });

  it("starts over rather than failing on a file that is not ours", () => {
    const path = join(dir, "garbage.json");
    writeFileSync(path, "not json");
    const store = new CertificateStore(path);
    expect(store.load("192.168.1.42")).toBeUndefined();
    store.save("192.168.1.42", { fingerprint: "AA", pem: "P" });
    expect(store.load("192.168.1.42")?.pem).toBe("P");
  });

  it("keeps nothing when there is nowhere to keep it", () => {
    const store = new CertificateStore(undefined);
    store.save("192.168.1.42", { fingerprint: "AA", pem: "P" });
    expect(store.load("192.168.1.42")).toBeUndefined();
  });
});
