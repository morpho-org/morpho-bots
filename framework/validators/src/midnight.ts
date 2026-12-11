import type { InputMarketParams } from '@morpho-org/blue-sdk';
import type {
  Group,
  Market,
  MarketParams,
  TreeCreateParams,
  TreeProof,
} from '@morpho-org/midnight-sdk';
import type {
  CommitmentSpec,
  Exposure,
  Log,
  Payload,
  ValidatorReading,
  TxPayload,
  TypedPayload,
  Validator,
} from '@repo/kernel';
import type { Address, Hex } from 'viem';

import {
  EcrecoverRatifierUtils,
  GroupUtils,
  MarketUtils,
  MAX_OFFER_CAP,
  MAX_TICK,
  midnightAbi,
  type Offer,
  OfferUtils,
  SetterRatifierUtils,
  setterRatifierAbi,
  Tree,
  TreeUtils,
} from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { marketParamsAbi } from '@morpho-org/morpho-ts/abis/marketParams';
import {
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  hashTypedData,
  isAddress,
  isAddressEqual,
  isHex,
  parseAbi,
  serializeSignature,
  size,
  zeroAddress,
} from 'viem';

import { InvalidValidatorConfigError } from './errors';
import { decodePayload, type PayloadItem } from './midnight-payload';

/** The API channel a signed tree is posted to for mempool validation, revealing its signature. */
const MIDNIGHT_API_CHANNEL = 'midnight-api';

const events = parseAbi([
  'event SetConsumed(address indexed caller, bytes32 indexed group, uint256 amount, address indexed onBehalf)',
  'event SetIsRootRatified(address indexed caller, address indexed maker, bytes32 indexed root, bool newIsRootRatified)',
]);

export const midnightCommitmentId = (group: Hex) => `midnight:${group.toLowerCase()}`;

/** An offer tree's groups as plain data: the witness form a kernel stores and this validator reads back. */
export const midnightWitness = (groups: readonly Pick<Group, 'offers'>[]): TreeCreateParams =>
  groups.map((group) => ({ offers: structuredClone(group.offers) }));

type Options = {
  chainId: number;
  /** The maker whose offers this kernel exposes; with an authorized signer it is not the signing account. */
  maker: Address;
  /** Market ids (`MarketUtils.toId`) offers may name; any other market is refused. */
  markets: readonly Hex[];
  /** The highest market continuous fee an offer may accept. */
  maxContinuousFeeCap: bigint;
  /** Markets whose units-capped sells may borrow against manually supplied loan-token collateral. */
  debtMarkets?: readonly Hex[];
  /**
   * The maker's `BlueBuyCallback` and the Blue Market it funds buys from. Every buy offer must name
   * it, with the callback data its `onBuy` decodes for this market; no sell offer may.
   */
  callback?: { address: Address; market: InputMarketParams };
  /** Whether reduce-only sells and redemptions pay the signing account instead of the maker, while it tops up the callback. */
  inflowsToSigner?: boolean;
};

type Signing = Readonly<{ ratifier: Address; account: string | undefined }>;

const NOTHING = {
  ok: true,
  creates: [],
  exposes: [],
  carries: [],
  retires: [],
  consumes: {},
} as const;
const refuse = (reason: string): ValidatorReading => ({ ok: false, reason });

const addressOf = (
  chainId: number,
  key: 'midnight' | 'midnightMempool' | 'ecrecoverRatifier' | 'setterRatifier',
) => {
  const address = getChainAddress(chainId, key);
  if (!address) throw new Error(`no ${key} address for chain ${chainId}`);
  return address;
};

const paramsOf = (market: MarketParams | Market) => ('params' in market ? market.params : market);

const same = (a: string, b: string) =>
  isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && isAddressEqual(a, b);

const isNonzeroAddress = (value: unknown): value is Address =>
  typeof value === 'string' && isAddress(value) && !isAddressEqual(value, zeroAddress);

/**
 * The `callbackData` a `BlueBuyCallback` offer carries for `market`: its `onBuy` decodes it with
 * `abi.decode(data, (MarketParams))` as the Blue Market it withdraws the fill from.
 */
export const blueBuyCallbackData = (market: InputMarketParams) =>
  encodeAbiParameters([marketParamsAbi], [market]);

/** The configured callback, and the one `callbackData` its `onBuy` takes. */
const callbackOf = (callback: NonNullable<Options['callback']>) => {
  if (typeof callback !== 'object' || callback === null)
    throw new InvalidValidatorConfigError('callback is not an address and a Blue Market');
  const { address, market } = callback;
  if (!isNonzeroAddress(address))
    throw new InvalidValidatorConfigError('callback is not a nonzero address');
  const malformed = new InvalidValidatorConfigError('callback market parameters do not encode');
  if (typeof market !== 'object' || market === null || typeof market.lltv !== 'bigint')
    throw malformed;
  try {
    const data = blueBuyCallbackData(market).toLowerCase();
    return { address, loanToken: market.loanToken, data };
  } catch {
    throw malformed;
  }
};

/** The proof an item's ratifier data carries, and the signature an ecrecover one reveals. */
const proofOf = (
  ratifierData: Hex,
  ecrecovered: boolean,
): { proof: TreeProof; signature?: string } | string => {
  const canonical = (encoded: Hex) => encoded.toLowerCase() === ratifierData.toLowerCase();
  try {
    if (!ecrecovered) {
      const proof = SetterRatifierUtils.decodeRatifierData(ratifierData);
      return canonical(SetterRatifierUtils.encodeRatifierData(proof))
        ? { proof }
        : 'ratifier data is not canonical';
    }
    const decoded = EcrecoverRatifierUtils.decodeRatifierData(ratifierData);
    if (!canonical(EcrecoverRatifierUtils.encodeRatifierData(decoded)))
      return 'ratifier data is not canonical';
    const { r, s, v } = decoded.signature;
    if (v !== 27 && v !== 28) return 'signature has an invalid v';
    return {
      proof: decoded,
      signature: serializeSignature({ r, s, yParity: v - 27 }).toLowerCase(),
    };
  } catch {
    return 'ratifier data does not decode';
  }
};

/**
 * The groups a cancellation's witness names as held by no kernel commitment. Cancelling one retires
 * nothing: it is still a full `setConsumed` on behalf of the maker, so it can only remove exposure.
 */
const cancelOnlyOf = (witness: unknown): ReadonlySet<string> | string => {
  if (witness === undefined) return new Set();
  const groups =
    typeof witness === 'object' && witness !== null && 'cancelOnly' in witness
      ? witness.cancelOnly
      : undefined;
  if (!Array.isArray(groups) || !groups.every((group) => isHex(group) && size(group) === 32))
    return 'cancellation witness is not a list of groups';
  return new Set(groups.map((group) => (group as Hex).toLowerCase()));
};

/**
 * The production Midnight offers validator: it decodes every quoter action with the Midnight SDK
 * and ABIs and refuses anything it cannot fully decode. Commitments are consumption groups; a buy
 * group may span allowlisted markets and reserves its loan token once, up to the group's cap; a sell
 * group stays in one market, where an opted-in borrowing sell reserves face debt up to its units cap
 * and a reduce-only sell reserves nothing. A redemption, a direct `withdraw` of the maker's credit in
 * an allowlisted market paid to the maker, or to the signing account while inflows go to it, commits
 * nothing. The callback and inflow rules bind only offers and redemptions it reads; a cancellation
 * reads no offer.
 * @throws {InvalidValidatorConfigError} When the callback or `inflowsToSigner` is malformed.
 */
export const midnightOffersValidator = (options: Options): Validator => {
  const { chainId, maker, inflowsToSigner } = options;
  if (typeof options.maxContinuousFeeCap !== 'bigint' || options.maxContinuousFeeCap < 0n)
    throw new TypeError('maxContinuousFeeCap must be a non-negative bigint');
  const midnight = addressOf(chainId, 'midnight');
  const mempool = addressOf(chainId, 'midnightMempool');
  const ecrecover = addressOf(chainId, 'ecrecoverRatifier');
  const setter = addressOf(chainId, 'setterRatifier');
  const markets = new Set(options.markets.map((id) => id.toLowerCase()));
  const debtMarkets = new Set(options.debtMarkets?.map((id) => id.toLowerCase()));
  if ([...debtMarkets].some((id) => !markets.has(id)))
    throw new TypeError('debt market must be allowlisted');
  if (inflowsToSigner !== undefined && typeof inflowsToSigner !== 'boolean')
    throw new InvalidValidatorConfigError('inflowsToSigner is not a boolean');
  const callback = options.callback === undefined ? undefined : callbackOf(options.callback);

  const cancel = (group: Hex): TxPayload => ({
    kind: 'tx',
    to: midnight,
    data: encodeFunctionData({
      abi: midnightAbi,
      functionName: 'setConsumed',
      args: [group, MAX_OFFER_CAP, maker],
    }),
    value: 0n,
  });

  const callbackRefusal = (offer: Offer): string | undefined => {
    const named = !same(offer.callback, zeroAddress) || offer.callbackData !== '0x';
    if (!callback) return named ? 'offer has a callback' : undefined;
    if (!offer.buy) return named ? 'sell offer names a callback' : undefined;
    if (!named) return 'buy offer does not name the configured callback';
    if (!same(offer.callback, callback.address)) return 'offer names another callback';
    if (offer.callbackData.toLowerCase() !== callback.data)
      return 'callback data is not the configured Blue Market';
    return same(paramsOf(offer.market).loanToken, callback.loanToken)
      ? undefined
      : 'callback market lends another token';
  };

  /** A borrowing sell pays the maker, whose debt it opens; a reduce-only sell pays the signing account while inflows go to it. */
  const sellRefusal = (offer: Offer, account: string | undefined): string | undefined => {
    if (!offer.reduceOnly) {
      if (!debtMarkets.has(MarketUtils.toId(offer.market).toLowerCase()))
        return 'sell offer must be reduce-only';
      if (offer.maxUnits === 0n) return 'borrowing sell must cap units';
    }
    if (offer.reduceOnly && inflowsToSigner)
      return account !== undefined && same(offer.receiverIfMakerIsSeller, account)
        ? undefined
        : 'reduce-only sell must pay the signer';
    return same(offer.receiverIfMakerIsSeller, maker)
      ? undefined
      : 'sell offer must pay the configured maker';
  };

  const offerRefusal = (offer: Offer, { ratifier, account }: Signing): string | undefined => {
    const market = paramsOf(offer.market);
    if (!same(offer.maker, maker)) return 'offer maker is not the configured maker';
    if (!same(offer.ratifier, ratifier))
      return 'offer ratifier does not match the ratification path';
    if (Number(market.chainId) !== chainId) return 'offer is for another chain';
    if (!same(market.midnight, midnight)) return 'offer names another Midnight';
    if (!markets.has(MarketUtils.toId(offer.market).toLowerCase())) return 'market not allowlisted';
    if ((offer.maxUnits === 0n) === (offer.maxAssets === 0n))
      return 'offer must cap exactly one of units or assets';
    const unbounded = callbackRefusal(offer);
    if (unbounded) return unbounded;
    if (offer.tick > MAX_TICK) return 'offer tick out of range';
    if (offer.continuousFeeCap > options.maxContinuousFeeCap)
      return 'offer accepts a continuous fee above the configured cap';
    if (offer.expiry > market.maturity) return 'offer expires after maturity';
    try {
      OfferUtils.validateOfferTimeRange({ start: offer.start, expiry: offer.expiry });
    } catch {
      return 'offer time range is invalid';
    }
    if (offer.buy) {
      if (offer.maxAssets === MAX_OFFER_CAP)
        return 'cash-capped buy must cap below the cancellation sentinel';
      return offer.reduceOnly || !same(offer.receiverIfMakerIsSeller, zeroAddress)
        ? 'buy offer must not be reduce-only or name a seller receiver'
        : undefined;
    }
    return sellRefusal(offer, account);
  };

  /** One commitment per consumption group, its id recomputed from the offers that share it. */
  const commitments = (
    offers: readonly Offer[],
    signing: Signing,
    exposure: Exposure,
  ): CommitmentSpec[] | string => {
    const byGroup = new Map<Hex, Offer[]>();
    for (const offer of offers) {
      const refusal = offerRefusal(offer, signing);
      if (refusal) return refusal;
      const group = offer.group.toLowerCase() as Hex;
      byGroup.set(group, [...(byGroup.get(group) ?? []), offer]);
    }
    const specs: CommitmentSpec[] = [];
    for (const [group, members] of byGroup) {
      const first = members[0]!;
      const shape = (o: Offer) =>
        [
          o.buy,
          o.reduceOnly,
          o.maxUnits,
          o.maxAssets,
          paramsOf(o.market).loanToken.toLowerCase(),
          o.buy ? undefined : MarketUtils.toId(o.market),
        ].join();
      if (members.some((o) => shape(o) !== shape(first)))
        return 'offer group mixes sides, reduce-only flags, caps, tokens, or markets';
      if (GroupUtils.hash(members).toLowerCase() !== group)
        return 'offer group does not hash to its offers';
      // A unit pays at most one loan asset, since every tick prices below 1e18:
      // https://github.com/morpho-org/midnight/blob/main/src/libraries/TickLib.sol (tickToPrice)
      const cap = first.maxUnits === 0n ? first.maxAssets : first.maxUnits;
      specs.push({
        id: midnightCommitmentId(group),
        exposure,
        resources: first.buy
          ? { [`loan:${paramsOf(first.market).loanToken.toLowerCase()}`]: cap }
          : first.reduceOnly
            ? {}
            : { [`debt:${MarketUtils.toId(first.market).toLowerCase()}`]: cap },
        cap,
        expiry: members.reduce((max, o) => (o.expiry > max ? o.expiry : max), 0n),
        neutralizer: cancel(group),
      });
    }
    return specs;
  };

  const treeOf = (witness: unknown): Tree | string => {
    try {
      return Tree.create(witness as TreeCreateParams);
    } catch {
      return 'witness is not an offer tree';
    }
  };

  const creating = (tree: Tree, signing: Signing, exposure: Exposure): ValidatorReading => {
    const creates = commitments(tree.offers, signing, exposure);
    return typeof creates === 'string' ? refuse(creates) : { ...NOTHING, creates };
  };

  const readTyped = (
    payload: TypedPayload,
    witness: unknown,
    account: string | undefined,
  ): ValidatorReading => {
    const tree = treeOf(witness);
    if (typeof tree === 'string') return refuse(tree);
    let signed: Hex;
    try {
      signed = hashTypedData(payload as Parameters<typeof hashTypedData>[0]);
    } catch {
      return refuse('typed data does not hash');
    }
    if (signed !== EcrecoverRatifierUtils.digest({ tree, chainId }))
      return refuse("typed data is not this tree's ratification");
    return creating(tree, { ratifier: ecrecover, account }, 'broadcast');
  };

  /** Validated before signing, a payload carries no ratifier data and reveals nothing; its offers must still be the tree's. */
  const unsigned = (
    items: readonly PayloadItem[],
    tree: Tree,
    signing: Signing,
  ): ValidatorReading => {
    const leaves = new Set(tree.offers.map((o) => o.hash.toLowerCase()));
    if (items.some((item) => !leaves.has(item.offer.hash.toLowerCase())))
      return refuse('payload offer is not a leaf of the tree');
    const groups = commitments(tree.offers, signing, 'broadcast');
    return typeof groups === 'string' ? refuse(groups) : NOTHING;
  };

  /**
   * A payload is the tree's own leaves, each proven to its root. An ecrecover signature ratifies
   * every leaf of the tree, so carrying it exposes every group of the tree, published or not.
   */
  const carrying = (
    items: readonly PayloadItem[],
    witness: unknown,
    account: string | undefined,
  ): ValidatorReading => {
    const tree = treeOf(witness);
    if (typeof tree === 'string') return refuse(tree);
    const ratifier = items[0]!.offer.ratifier;
    const ecrecovered = same(ratifier, ecrecover);
    if (!ecrecovered && !same(ratifier, setter)) return refuse('payload names an unknown ratifier');
    const unratified = items.filter((item) => item.ratifierData === '0x').length;
    if (unratified === items.length) return unsigned(items, tree, { ratifier, account });
    if (unratified > 0) return refuse('payload mixes ratified and unratified items');
    const signatures = new Set<string>();
    for (const { offer, ratifierData } of items) {
      if (!same(offer.ratifier, ratifier)) return refuse('payload mixes ratifiers');
      const decoded = proofOf(ratifierData, ecrecovered);
      if (typeof decoded === 'string') return refuse(decoded);
      const { proof, signature } = decoded;
      if (signature) signatures.add(signature);
      if (proof.root.toLowerCase() !== tree.root.toLowerCase())
        return refuse("payload is not this tree's");
      if (
        !TreeUtils.verifyProof({
          offer,
          root: tree.root,
          leafIndex: proof.leafIndex,
          proof: proof.proof,
        })
      )
        return refuse('payload offer is not a leaf of the tree');
    }
    const groups = commitments(
      tree.offers,
      { ratifier, account },
      ecrecovered ? 'broadcast' : 'inclusion',
    );
    if (typeof groups === 'string') return refuse(groups);
    if (!ecrecovered) return NOTHING;
    if (signatures.size !== 1) return refuse('payload carries more than one signature');
    return { ...NOTHING, exposes: groups.map((g) => g.id), carries: [...signatures] };
  };

  const strictCall = <abi extends typeof midnightAbi | typeof setterRatifierAbi>(
    abi: abi,
    data: Hex,
  ) => {
    try {
      const decoded = decodeFunctionData({ abi, data });
      const reencoded = encodeFunctionData({ abi, ...decoded } as Parameters<
        typeof encodeFunctionData
      >[0]);
      return reencoded.toLowerCase() === data.toLowerCase() ? decoded : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The reading of a Midnight `withdraw`, or `undefined` for any other call. A redemption pays the
   * maker's own credit to the maker, or to the signing account while inflows go to it.
   */
  const redeemed = (
    data: Hex,
    witness: unknown,
    account: string | undefined,
  ): ValidatorReading | undefined => {
    const call = strictCall(midnightAbi, data);
    if (call?.functionName !== 'withdraw') return undefined;
    const [market, units, onBehalf, receiver] = call.args as readonly [
      MarketParams,
      bigint,
      Address,
      Address,
    ];
    if (witness !== undefined) return refuse('a redemption takes no witness');
    if (!same(onBehalf, maker)) return refuse('withdraws on behalf of another maker');
    const payee = inflowsToSigner ? account : maker;
    if (payee === undefined || !same(receiver, payee))
      return refuse(
        inflowsToSigner
          ? 'withdraws to a receiver other than the signer'
          : 'withdraws to a receiver other than the maker',
      );
    if (market.chainId !== BigInt(chainId))
      return refuse('withdraws from a market on another chain');
    if (!same(market.midnight, midnight))
      return refuse('withdraws from a market on another Midnight');
    if (
      market.collateralParams.some(
        (collateral, i, all) => i > 0 && BigInt(all[i - 1]!.token) >= BigInt(collateral.token),
      )
    )
      return refuse('withdraws from a market whose collaterals are not strictly ascending');
    if (!markets.has(MarketUtils.toId(market).toLowerCase()))
      return refuse('market not allowlisted');
    if (units === 0n) return refuse('withdraws nothing');
    return NOTHING;
  };

  const cancelled = (data: Hex): { group: Hex } | { refusal: string } => {
    const call = strictCall(midnightAbi, data);
    if (call?.functionName !== 'setConsumed') return { refusal: 'only setConsumed cancels' };
    const [group, amount, onBehalf] = call.args;
    if (amount !== MAX_OFFER_CAP) return { refusal: 'a partial setConsumed is not a cancellation' };
    if (!same(onBehalf, maker)) return { refusal: 'cancels on behalf of another maker' };
    return { group };
  };

  const readTx = (
    payload: TxPayload,
    witness: unknown,
    account: string | undefined,
  ): ValidatorReading => {
    if (payload.value !== 0n) return refuse('nonzero value');
    const data = payload.data as Hex;
    if (same(payload.to, mempool)) {
      const items = decodePayload(data);
      return typeof items === 'string' ? refuse(items) : carrying(items, witness, account);
    }
    if (same(payload.to, setter)) {
      const call = strictCall(setterRatifierAbi, data);
      if (call?.functionName !== 'setIsRootRatified')
        return refuse('only setIsRootRatified is recognized');
      const [ratifiedFor, root, ratified] = call.args;
      if (!same(ratifiedFor, maker)) return refuse('ratifies for another maker');
      if (!ratified) return refuse('unratifying is not modeled');
      const tree = treeOf(witness);
      if (typeof tree === 'string') return refuse(tree);
      if (root.toLowerCase() !== tree.root.toLowerCase())
        return refuse('tree does not hash to the ratified root');
      return creating(tree, { ratifier: setter, account }, 'inclusion');
    }
    if (same(payload.to, midnight)) {
      const redemption = redeemed(data, witness, account);
      if (redemption) return redemption;
      const unheld = cancelOnlyOf(witness);
      if (typeof unheld === 'string') return refuse(unheld);
      const retiring = (groups: readonly Hex[]): ValidatorReading => ({
        ...NOTHING,
        retires: groups
          .filter((group) => !unheld.has(group.toLowerCase()))
          .map(midnightCommitmentId),
      });
      const single = cancelled(data);
      if ('group' in single) return retiring([single.group]);
      const batch = strictCall(midnightAbi, data);
      if (batch?.functionName !== 'multicall') return refuse(single.refusal);
      const [calls] = batch.args as readonly [readonly Hex[]];
      if (calls.length === 0) return refuse('empty multicall');
      const groups: Hex[] = [];
      for (const call of calls) {
        const inner = cancelled(call);
        if (!('group' in inner)) return refuse(`multicall: ${inner.refusal}`);
        groups.push(inner.group);
      }
      return retiring(groups);
    }
    return refuse('unrecognized target');
  };

  const read = (payload: Payload, witness: unknown, account: string): ValidatorReading => {
    if (payload.kind === 'typed') return readTyped(payload, witness, account);
    if (payload.kind === 'tx') return readTx(payload, witness, account);
    const posted = payload.message.payload;
    if (typeof posted !== 'string') return refuse('release carries no payload');
    const items = decodePayload(posted as Hex);
    return typeof items === 'string' ? refuse(items) : carrying(items, witness, account);
  };

  const logged = (
    logs: readonly Log[],
    address: Address,
    matches: (event: ReturnType<typeof decode>) => boolean,
  ) => logs.some((log) => same(log.address, address) && matches(decode(log)));

  const decode = (log: Log) => {
    try {
      return decodeEventLog({
        abi: events,
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data as Hex,
      });
    } catch {
      return undefined;
    }
  };

  const confirm = (payload: TxPayload, logs: readonly Log[]) => {
    const reading = readTx(payload, undefined, undefined);
    if (same(payload.to, setter)) {
      const call = strictCall(setterRatifierAbi, payload.data as Hex);
      if (call?.functionName !== 'setIsRootRatified') return false;
      const [, root] = call.args;
      return logged(
        logs,
        setter,
        (event) =>
          event?.eventName === 'SetIsRootRatified' &&
          same(event.args.maker, maker) &&
          event.args.root.toLowerCase() === root.toLowerCase() &&
          event.args.newIsRootRatified,
      );
    }
    if (same(payload.to, midnight) && reading.ok)
      return reading.retires.every((id) =>
        logged(
          logs,
          midnight,
          (event) =>
            event?.eventName === 'SetConsumed' &&
            same(event.args.onBehalf, maker) &&
            midnightCommitmentId(event.args.group) === id &&
            event.args.amount === MAX_OFFER_CAP,
        ),
      );
    return true;
  };

  return {
    id: 'midnight-offers',
    version: 6,
    accepts: [2, 3, 4, 5],
    claims: (payload) =>
      payload.kind === 'typed'
        ? same(payload.domain.verifyingContract ?? '', ecrecover)
        : payload.kind === 'release'
          ? payload.channel === MIDNIGHT_API_CHANNEL
          : [midnight, mempool, setter].some((target) => same(payload.to, target)),
    read: (payload, witness, context) => {
      try {
        return read(payload, witness, context.account);
      } catch {
        return refuse('validator threw');
      }
    },
    confirm,
  };
};
