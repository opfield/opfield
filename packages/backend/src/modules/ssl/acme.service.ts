import * as acme from 'acme-client';
import { createChildLogger } from '@/lib/logger.js';
import { x509 } from '@/lib/x509.js';
import { AppError } from '@/middleware/error-handler.js';

const logger = createChildLogger('ACMEService');

export function dns01RecordNameForDomain(domain: string): string {
  const normalized = domain.startsWith('*.') ? domain.slice(2) : domain;
  return `_acme-challenge.${normalized}`;
}

/**
 * The local check that a challenge is in place before the CA is asked to validate it. For HTTP-01 it gives up after
 * 30 s: acme-client's default of about three minutes held the request open that long for a name the CA can never
 * reach. DNS-01 keeps acme-client's default (10 attempts, 5-30 s apart, about three minutes): a new TXT record can take
 * that long to show at the resolver, above all in automatic renewals.
 */
const HTTP01_SELF_CHECK_BACKOFF = { backoffAttempts: 3, backoffMin: 2000, backoffMax: 4000 } as const;
const HTTP01_SELF_CHECK_TIMEOUT_MS = 30_000;

type ChallengeCheckArgs = Parameters<acme.Client['verifyChallenge']>;

export interface ACMEServiceOptions {
  /** ACME directory used instead of Let's Encrypt (production or staging), e.g. a test CA. */
  directoryUrl?: string;
}

/** The ACME account of one directory: its key and, once registered, its URL. */
export interface AcmeAccountRecord {
  accountKeyPem: string;
  accountUrl?: string;
  contactEmail?: string;
}

/** Where the one ACME account per directory is kept (encrypted, see DatabaseAcmeAccountStore). */
export interface AcmeAccountStore {
  get(directoryUrl: string): Promise<AcmeAccountRecord | null>;
  /** Stores the account unless the directory has one already, and returns the stored one (the first writer wins). */
  create(directoryUrl: string, account: AcmeAccountRecord): Promise<AcmeAccountRecord>;
  setAccountUrl(directoryUrl: string, accountUrl: string): Promise<void>;
}

export class ACMEService {
  constructor(private readonly options: ACMEServiceOptions = {}) {}

  /**
   * Set by bootstrap: every order without a key of its own uses the stored account of its directory, registered once,
   * instead of registering a new account per order (the CA limits new registrations per address).
   */
  accountStore?: AcmeAccountStore;
  /** Account setup per directory runs one at a time, so concurrent first orders register one account. */
  private readonly accountSetups = new Map<string, Promise<unknown>>();

  /** Set by bootstrap to resolve and deploy HTTP-01 challenges through Domain ingress affinity. */
  onHttp01Preflight?: (domains: string[]) => Promise<void>;
  onChallengeCreate?: (token: string, content: string, domain: string) => Promise<void>;
  onChallengeRemove?: (token: string, domain: string) => Promise<void>;

  private getAcmeEmail(contactEmail?: string): string {
    const email = contactEmail?.trim();
    if (!email) {
      throw new AppError(
        400,
        'ACME_CONTACT_EMAIL_MISSING',
        'A contact email is required for ACME certificate issuance'
      );
    }
    return email;
  }

  /**
   * A client on the stored account of the directory. Without a stored account one is created, registered and
   * stored first; with no store configured every call registers a new account, as before.
   */
  private async directoryAccountClient(
    staging: boolean | undefined,
    contactEmail?: string
  ): Promise<{ client: acme.Client; accountKey: Buffer }> {
    const directoryUrl = this.getDirectoryUrl(staging);
    const store = this.accountStore;
    if (!store) {
      const accountKey = await acme.crypto.createPrivateKey();
      const client = new acme.Client({ directoryUrl, accountKey });
      await this.createAccount(client, contactEmail);
      return { client, accountKey };
    }
    const account = await this.oneSetupPerDirectory(directoryUrl, async () => {
      const stored = await store.get(directoryUrl);
      if (stored?.accountUrl) return stored;
      const email = this.getAcmeEmail(contactEmail);
      const created =
        stored ??
        (await store.create(directoryUrl, {
          accountKeyPem: (await acme.crypto.createPrivateKey()).toString(),
          contactEmail: email,
        }));
      if (created.accountUrl) return created;
      const client = new acme.Client({ directoryUrl, accountKey: Buffer.from(created.accountKeyPem) });
      // A key the CA knows already (another process registered it meanwhile) returns that account.
      await this.createAccount(client, email);
      const accountUrl = client.getAccountUrl();
      await store.setAccountUrl(directoryUrl, accountUrl);
      logger.info('ACME account registered for the directory', { directoryUrl });
      return { ...created, accountUrl };
    });
    const accountKey = Buffer.from(account.accountKeyPem);
    return { client: new acme.Client({ directoryUrl, accountKey, accountUrl: account.accountUrl }), accountKey };
  }

  private oneSetupPerDirectory<T>(directoryUrl: string, task: () => Promise<T>): Promise<T> {
    const previous = this.accountSetups.get(directoryUrl) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const settled = run.catch(() => undefined);
    this.accountSetups.set(directoryUrl, settled);
    void settled.then(() => {
      if (this.accountSetups.get(directoryUrl) === settled) this.accountSetups.delete(directoryUrl);
    });
    return run;
  }

  /** A client on the account whose key an order was started with (the stored account skips registration). */
  private async accountClientForKey(
    accountKeyPem: string,
    staging: boolean | undefined,
    contactEmail?: string
  ): Promise<{ client: acme.Client; accountKey: Buffer }> {
    const directoryUrl = this.getDirectoryUrl(staging);
    const accountKey = Buffer.from(accountKeyPem);
    const stored = await this.accountStore?.get(directoryUrl);
    if (stored?.accountUrl && stored.accountKeyPem.trim() === accountKeyPem.trim()) {
      return { client: new acme.Client({ directoryUrl, accountKey, accountUrl: stored.accountUrl }), accountKey };
    }
    const client = new acme.Client({ directoryUrl, accountKey });
    await this.createAccount(client, contactEmail);
    return { client, accountKey };
  }

  private async createAccount(client: acme.Client, contactEmail?: string): Promise<void> {
    const email = this.getAcmeEmail(contactEmail);
    try {
      await client.createAccount({
        termsOfServiceAgreed: true,
        contact: [`mailto:${email}`],
      });
    } catch (error) {
      const providerMessage = error instanceof Error ? error.message : 'Unknown ACME provider error';
      throw new AppError(
        400,
        'ACME_CONTACT_EMAIL_REJECTED',
        `ACME provider rejected contact email "${email}": ${providerMessage}`
      );
    }
  }

  /**
   * Request a certificate via HTTP-01 challenge (fully automatic).
   */
  requestCertHTTP01(...args: Parameters<ACMEService['orderHTTP01']>): ReturnType<ACMEService['orderHTTP01']> {
    return this.issuing(args[0], () => this.orderHTTP01(...args));
  }

  /**
   * Start DNS-01 challenge — returns records user must create.
   * Does NOT verify yet; user must create TXT records first.
   */
  requestCertDNS01Start(...args: Parameters<ACMEService['startDNS01']>): ReturnType<ACMEService['startDNS01']> {
    return this.issuing(args[0], () => this.startDNS01(...args));
  }

  /**
   * Complete DNS-01 challenge after user creates TXT records.
   */
  requestCertDNS01Verify(...args: Parameters<ACMEService['completeDNS01']>): ReturnType<ACMEService['completeDNS01']> {
    return this.issuing(args[2], () => this.completeDNS01(...args));
  }

  private async orderHTTP01(
    domains: string[],
    staging?: boolean,
    contactEmail?: string,
    /** Reuses this ACME account instead of registering a new one (repeated orders stay within account limits). */
    accountKeyPem?: string
  ): Promise<{
    certificatePem: string;
    privateKeyPem: string;
    chainPem: string;
    notBefore: Date;
    notAfter: Date;
    accountKey: string;
  }> {
    logger.info('Requesting ACME cert via HTTP-01', { domains });

    await this.onHttp01Preflight?.(domains);

    // 1-2. The account: the caller's own key, or the stored account of the directory.
    const { client, accountKey } = accountKeyPem
      ? await this.accountClientForKey(accountKeyPem, staging, contactEmail)
      : await this.directoryAccountClient(staging, contactEmail);

    // 3. Create order
    const order = await client.createOrder({
      identifiers: domains.map((d) => ({ type: 'dns' as const, value: d })),
    });

    // 4. Process authorizations
    const authorizations = await client.getAuthorizations(order);
    const challengeCleanups: string[] = [];

    try {
      for (const authz of authorizations) {
        const challenge = authz.challenges.find((c) => c.type === 'http-01');
        if (!challenge) {
          throw new Error(`No HTTP-01 challenge found for ${authz.identifier.value}`);
        }

        // 5. Write challenge token
        const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);

        if (!/^[A-Za-z0-9_-]+$/.test(challenge.token)) {
          throw new Error('Invalid ACME challenge token format');
        }

        // Challenge file is deployed to nginx node via the daemon
        // The caller (SSLService) must deploy the challenge before calling this method
        // or pass a challengeCreateFn. For now, we use a callback if provided.
        if (this.onChallengeCreate) {
          await this.onChallengeCreate(challenge.token, keyAuthorization, authz.identifier.value);
          challengeCleanups.push(challenge.token);
        }

        logger.debug('Challenge token written', { domain: authz.identifier.value, token: challenge.token });

        // 6. Verify and complete challenge
        await this.selfCheck(accountKey, staging, authz, challenge);
        await client.completeChallenge(challenge);
        await client.waitForValidStatus(challenge);
      }

      // 7. Finalize order with CSR
      const [key, csr] = await acme.crypto.createCsr({
        commonName: domains[0],
        altNames: domains,
      });

      const finalized = await client.finalizeOrder(order, csr);
      const certPem = await client.getCertificate(finalized);

      // 8. Parse certificate to extract dates
      const { notBefore, notAfter } = this.parseCertDates(certPem);

      // 9. Split cert and chain
      const { certificate, chain } = this.splitCertChain(certPem);

      logger.info('ACME HTTP-01 certificate obtained', { domains, notAfter });

      return {
        certificatePem: certificate,
        privateKeyPem: key.toString(),
        chainPem: chain,
        notBefore,
        notAfter,
        accountKey: accountKey.toString(),
      };
    } finally {
      // 10. Clean up challenge tokens via daemon
      for (const token of challengeCleanups) {
        try {
          if (this.onChallengeRemove) {
            const authorization = authorizations.find((authz) =>
              authz.challenges.some((challenge) => challenge.type === 'http-01' && challenge.token === token)
            );
            await this.onChallengeRemove(token, authorization?.identifier.value ?? domains[0]!);
          }
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  private async startDNS01(
    domains: string[],
    staging?: boolean,
    contactEmail?: string
  ): Promise<{
    accountKey: string;
    orderUrl: string;
    challenges: Array<{
      domain: string;
      recordName: string;
      recordValue: string;
    }>;
  }> {
    logger.info('Starting ACME DNS-01 challenge', { domains });

    // 1-2. The stored account of the directory (the order is completed later with the same key).
    const { client, accountKey } = await this.directoryAccountClient(staging, contactEmail);

    // 3. Create order
    const order = await client.createOrder({
      identifiers: domains.map((d) => ({ type: 'dns' as const, value: d })),
    });

    // 4. Get DNS-01 challenges
    const authorizations = await client.getAuthorizations(order);
    const challenges: Array<{
      domain: string;
      recordName: string;
      recordValue: string;
    }> = [];

    for (const authz of authorizations) {
      const challenge = authz.challenges.find((c) => c.type === 'dns-01');
      if (!challenge) {
        throw new Error(`No DNS-01 challenge found for ${authz.identifier.value}`);
      }

      const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);

      challenges.push({
        domain: authz.identifier.value,
        recordName: dns01RecordNameForDomain(authz.identifier.value),
        recordValue: keyAuthorization,
      });
    }

    logger.info('DNS-01 challenges prepared', { domains, challengeCount: challenges.length });

    return {
      accountKey: accountKey.toString(),
      orderUrl: order.url,
      challenges,
    };
  }

  private async completeDNS01(
    accountKeyPem: string,
    orderUrl: string,
    domains: string[],
    staging?: boolean,
    contactEmail?: string
  ): Promise<{
    certificatePem: string;
    privateKeyPem: string;
    chainPem: string;
    notBefore: Date;
    notAfter: Date;
  }> {
    logger.info('Completing ACME DNS-01 verification', { domains });

    // 1. The account the order was started with
    const { client, accountKey } = await this.accountClientForKey(accountKeyPem, staging, contactEmail);

    // 2. Get existing order
    const order = await client.getOrder({ url: orderUrl } as any);

    // 3. Verify challenges
    const authorizations = await client.getAuthorizations(order);

    for (const authz of authorizations) {
      const challenge = authz.challenges.find((c) => c.type === 'dns-01');
      if (!challenge) {
        throw new Error(`No DNS-01 challenge found for ${authz.identifier.value}`);
      }

      await this.selfCheck(accountKey, staging, authz, challenge);
      await client.completeChallenge(challenge);
      await client.waitForValidStatus(challenge);
    }

    // 4. Finalize order with CSR
    const [key, csr] = await acme.crypto.createCsr({
      commonName: domains[0],
      altNames: domains,
    });

    const finalized = await client.finalizeOrder(order, csr);
    const certPem = await client.getCertificate(finalized);

    // 5. Parse certificate dates
    const { notBefore, notAfter } = this.parseCertDates(certPem);

    // 6. Split cert and chain
    const { certificate, chain } = this.splitCertChain(certPem);

    logger.info('ACME DNS-01 certificate obtained', { domains, notAfter });

    return {
      certificatePem: certificate,
      privateKeyPem: key.toString(),
      chainPem: chain,
      notBefore,
      notAfter,
    };
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Errors of the CA or of the challenge flow reach the caller with a code and the reason, not as a bare 500. */
  private async issuing<T>(domains: string[], run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof AppError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn('ACME certificate request failed', { domains, error: reason });
      throw new AppError(
        400,
        'ACME_ISSUANCE_FAILED',
        `Certificate for ${domains.join(', ')} was not issued: ${reason}`
      );
    }
  }

  /** Checks the challenge is in place, as the CA will see it (HTTP-01 within a short budget, see above). */
  private async selfCheck(
    accountKey: Buffer,
    staging: boolean | undefined,
    authz: ChallengeCheckArgs[0],
    challenge: ChallengeCheckArgs[1]
  ): Promise<void> {
    const http01 = challenge.type === 'http-01';
    const checker = new acme.Client({
      directoryUrl: this.getDirectoryUrl(staging),
      accountKey,
      ...(http01 ? HTTP01_SELF_CHECK_BACKOFF : {}),
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const check = checker.verifyChallenge(authz, challenge);
      await (http01
        ? Promise.race([
            check,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`no answer within ${HTTP01_SELF_CHECK_TIMEOUT_MS / 1000} s`)),
                HTTP01_SELF_CHECK_TIMEOUT_MS
              );
            }),
          ])
        : check);
    } catch (error) {
      const name = authz.identifier.value;
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppError(
        400,
        'ACME_CHALLENGE_NOT_REACHABLE',
        challenge.type === 'dns-01'
          ? `The TXT record ${dns01RecordNameForDomain(name)} is not visible yet: ${reason}`
          : `${name} does not serve its ACME challenge at http://${name}/.well-known/acme-challenge/ (${reason}). The name must resolve to a public address of an ingress node that answers on port 80.`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private getDirectoryUrl(staging?: boolean): string {
    if (this.options.directoryUrl) return this.options.directoryUrl;
    return staging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production;
  }

  /**
   * Parse notBefore/notAfter from a PEM certificate using @peculiar/x509.
   */
  private parseCertDates(certPem: string): { notBefore: Date; notAfter: Date } {
    // Extract the first certificate from the PEM bundle
    const match = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    if (!match) {
      throw new Error('Failed to parse certificate PEM');
    }

    const cert = new x509.X509Certificate(match[0]);
    return {
      notBefore: cert.notBefore,
      notAfter: cert.notAfter,
    };
  }

  /**
   * Split a full-chain PEM into the leaf certificate and the chain.
   */
  private splitCertChain(fullChainPem: string): { certificate: string; chain: string } {
    const certs = fullChainPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!certs || certs.length === 0) {
      throw new Error('No certificates found in PEM');
    }

    const certificate = certs[0];
    const chain = certs.slice(1).join('\n');

    return { certificate, chain };
  }
}
