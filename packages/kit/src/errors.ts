import type { PolicyCheck } from './policy';

/** A transaction kernel was asked about a commitment, which nothing it signs can create. */
export class NoCommitmentsError extends Error {
  constructor(ids: readonly string[]) {
    super(`this account holds no commitments, yet was asked about ${ids.length} of them`);
    this.name = 'NoCommitmentsError';
  }
}

/** Effects built without a typed signer were asked to sign typed data; they sign transactions only. */
export class NoTypedSignerError extends Error {
  constructor() {
    super('this kernel signs transactions only, so it refuses typed data');
    this.name = 'NoTypedSignerError';
  }
}

/** Raised when a prepared transaction fails the default-deny policy — an upstream bug, never sent. */
export class PolicyViolationError extends Error {
  readonly code = 'policy_violation';

  constructor(
    message: string,
    readonly check: PolicyCheck,
  ) {
    super(message);
    this.name = 'PolicyViolationError';
  }
}

/** Kit has no block time for a chain, so a time bound cannot be converted to its blocks. */
export class MissingBlockTimeError extends Error {
  constructor(readonly chainId: number) {
    super(`no block time is known for chain ${chainId}`);
    this.name = 'MissingBlockTimeError';
  }
}

/** A finality depth the kernel's reorg window cannot reach, so finality would never advance. */
export class FinalityBeyondWindowError extends Error {
  constructor(
    readonly chainId: number,
    readonly depth: number,
    readonly window: number,
  ) {
    super(
      `chain ${chainId}: a finality depth of ${depth} blocks reaches past the ${window}-block reorg window; choose a depth below ${window}`,
    );
    this.name = 'FinalityBeyondWindowError';
  }
}

/**
 * A nonce read pinned to a block the kernel just read reached a node that has not seen that block,
 * or does not hold it canonical: behind a load balancer, one backend can trail the one that served
 * the head. The next poll reads a fresh head.
 */
export class LaggingNodeError extends Error {
  constructor() {
    super('the node has not caught up with the block the nonce read is pinned to');
    this.name = 'LaggingNodeError';
  }
}

/** A kernel setting is missing or out of range. The message names the setting, never its value. */
export class InvalidKernelSettingError extends Error {
  constructor(
    readonly setting: string,
    requirement: string,
  ) {
    super(`${setting} ${requirement}`);
    this.name = 'InvalidKernelSettingError';
  }
}

/** The kernel's signing guard refused: what the signature would authorize no longer holds. */
export class SignWithdrawnError extends Error {
  constructor() {
    super('the signature was withdrawn before signing');
    this.name = 'SignWithdrawnError';
  }
}

/** The candidate's fee ceiling cannot fund a valid transaction or replacement. */
export class FeeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeeLimitError';
  }
}

/** The node prepared transaction fields other than those the caller authorized. */
export class PreparedTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreparedTransactionError';
  }
}

/** A journal file could not be created, written, synchronized, or closed. */
export class JournalFileError extends Error {
  constructor(operation: string, cause: unknown) {
    super(`the journal file could not ${operation}`, { cause });
    this.name = 'JournalFileError';
  }
}

/** The image does not say which build it is, so its journal could not name the source it ran. */
export class MissingBuildIdentityError extends Error {
  constructor() {
    super(
      'BUILD_REVISION (the git commit) and BUILD_IMAGE_TAG must be set when the image is built so the journal names its build',
    );
    this.name = 'MissingBuildIdentityError';
  }
}

/** `JOURNAL_RUN_CAP_BYTES` is missing or not a byte count the journal can be capped at. */
export class InvalidJournalRunCapError extends Error {
  constructor(minimum: number) {
    super(`JOURNAL_RUN_CAP_BYTES must be set to a whole number of bytes, at least ${minimum}`);
    this.name = 'InvalidJournalRunCapError';
  }
}

/** A configured address holds no contract code on this chain. */
export class ContractNotDeployedError extends Error {
  constructor(label: string, address: string, hint?: string) {
    super(`${label} (${address}) holds no contract code on this chain${hint ? ` — ${hint}` : ''}`);
    this.name = 'ContractNotDeployedError';
  }
}

/** `MAX_DEPLOYLESS_BATCH_SIZE` is set but is not a positive safe integer. */
export class InvalidBatchSizeError extends Error {
  constructor() {
    super('MAX_DEPLOYLESS_BATCH_SIZE must be a positive safe integer');
    this.name = 'InvalidBatchSizeError';
  }
}

export class InvalidRpcEndpointError extends Error {
  override readonly name = 'InvalidRpcEndpointError';

  constructor(position: 'primary' | 'fallback', reason: 'missing' | 'malformed') {
    super(`${position} RPC endpoint is ${reason}`);
  }
}

/** Sanitized signer-construction or remote-signing failure. */
export class SignerAccountError extends Error {
  readonly name = 'SignerAccountError';

  /**
   * Creates a sanitized account failure from an allowlisted operation only.
   * @param operation - Stable signer operation that failed without retaining secret material.
   */
  constructor(
    readonly operation:
      | 'signer-address'
      | 'keystore-read'
      | 'keystore-decrypt'
      | 'kms-public-key'
      | 'kms-sign',
  ) {
    super(`Signer account ${operation} failed`);
  }
}

/** A Morpho API URL that would carry the API key in plaintext. */
export class InsecureMorphoApiUrlError extends Error {
  constructor() {
    super('Morpho API URLs must use https: requests may carry MORPHO_API_KEY');
    this.name = 'InsecureMorphoApiUrlError';
  }
}

/** A named RPC source is incomplete, contradictory, or unsupported. */
export class NamedRpcSourceConfigError extends Error {
  constructor(
    readonly setting: string,
    requirement: string,
  ) {
    super(`${setting} ${requirement}`);
    this.name = 'NamedRpcSourceConfigError';
  }
}
