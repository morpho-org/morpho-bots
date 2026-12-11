import type { Command, KernelEffects, Payload as KernelPayload, StepSpec } from '@repo/kernel';
import type { BlueFundingConfig } from '@repo/validators';
import type { Address, Hex } from 'viem';

import {
  EcrecoverRatifierUtils,
  Payload,
  Tree,
  type TreeCreateParams,
} from '@morpho-org/midnight-sdk';
import { blueAbi } from '@morpho-org/morpho-sdk/abis';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { parseIntentId } from '@repo/controller';
import {
  midnightCancellation,
  midnightCommitmentGroup,
  midnightPublicationPlan,
  midnightRedemption,
} from '@repo/validators';
import { encodeFunctionData, erc20Abi, maxUint256 } from 'viem';

import type { BootstrapActPayload } from '../../application/engine/bootstrap-decision';
import type { Act } from '../../application/engine/decision';
import type { FundingAct } from '../../application/engine/funding';
import type { LadderActPayload } from '../../application/engine/ladder-decision';
import type { RedemptionActPayload } from '../../application/engine/redemption';

import { UnplannedPublicationError } from '../../errors';
import { DRY_SIGNATURE } from '../kernel/dry-world';

type Publication =
  | Extract<LadderActPayload, { publication: unknown }>
  | Extract<BootstrapActPayload, { publication: unknown }>;

/** Who the quoter's plans sign as, and how a tree is ratified on its chain. */
export type QuoterSigning = Readonly<{
  chainId: number;
  maker: Address;
  signer: Address;
  /** Who a redemption pays when not the maker: the signer, while its inflows top up the callback. */
  receiver?: Address;
  /** Resolved only when a publication is planned, so a run that publishes nothing never needs it. */
  ratifier: () => 'ecrecover' | 'setter';
}>;

/** Where the signer's funding calls go, as its validator allows them, without the signer. */
export type FundingTargets = DistributiveOmit<BlueFundingConfig, 'signer'>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * The one transaction of a funding act. Supply mode: the loan token's approval of Blue for the
 * maximum, or Blue's `supply` of `assets` by assets for the callback with no callback data.
 * Return mode: the loan token's transfer of `assets` to the maker.
 * @param targets - The mode, chain and the accounts its calls name.
 * @param act - The funding act to plan.
 * @returns Its one step.
 */
export const fundingSteps = (targets: FundingTargets, act: FundingAct): StepSpec[] => {
  const blue = getChainAddress(targets.chainId, 'morpho');
  const call =
    targets.mode === 'return'
      ? {
          to: targets.loanToken,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'transfer',
            args: [targets.maker, act.assets],
          }),
        }
      : act.operation === 'approve'
        ? {
            to: targets.market.loanToken,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [blue, maxUint256],
            }),
          }
        : {
            to: blue,
            data: encodeFunctionData({
              abi: blueAbi,
              functionName: 'supply',
              args: [targets.market, act.assets, 0n, targets.callback, '0x'],
            }),
          };
  return [{ kind: 'tx', payload: { kind: 'tx', ...call, value: 0n } }];
};

/** The tree a replacement publishes, as its act recorded it. */
const treeOf = (act: Act): TreeCreateParams | undefined =>
  act.kind === 'replace' ? (act.payload as unknown as Publication).publication.witness : undefined;

/**
 * The kernel steps of one act: a redemption's one `withdraw` of the maker's credit, paid to
 * `receiver` or else the maker, or a cancellation of the groups it names, if any, then for a
 * replacement the publication of its prepared tree, whose dependent step the materializer builds.
 * @param signing - Chain, maker, signer, any redemption receiver, and the lazily resolved ratifier
 * kind.
 * @param act - The act to plan.
 * @returns The ordered steps; empty for a cancellation that names no group.
 */
export const quoterSteps = (signing: QuoterSigning, act: Act): StepSpec[] => {
  if (act.kind === 'redeem') {
    const { params, units } = act.payload as unknown as RedemptionActPayload;
    return [
      {
        kind: 'tx',
        payload: midnightRedemption(signing.chainId, signing.maker, {
          market: params,
          units,
          ...(signing.receiver && { receiver: signing.receiver }),
        }),
      },
    ];
  }
  const cancel = (act.payload as unknown as { cancel: readonly string[] }).cancel;
  const cancellation: StepSpec[] =
    cancel.length === 0
      ? []
      : [
          {
            kind: 'tx',
            payload: midnightCancellation(
              signing.chainId,
              signing.maker,
              cancel.map((id) => midnightCommitmentGroup(id)),
            ),
          },
        ];
  const witness = treeOf(act);
  if (witness === undefined) return cancellation;
  const { steps } = midnightPublicationPlan({
    ...signing,
    ratifier: signing.ratifier(),
    tree: Tree.create(witness),
  });
  return [...cancellation, ...steps];
};

/**
 * The publication a dry run hands the kernel: an Ecrecover tree's leaves carrying the dry signature,
 * unverified, since no one signed. A Setter publication needs no signature and is built as live.
 */
const dryEcrecover = async (chainId: number, witness: TreeCreateParams) => {
  const tree = Tree.create(witness);
  const items = tree.offers.map((offer, leafIndex) => ({
    offer,
    ratifierData: EcrecoverRatifierUtils.ratifierData({
      tree,
      leafIndex: BigInt(leafIndex),
      signature: DRY_SIGNATURE as Hex,
    }),
  }));
  return {
    payload: {
      kind: 'tx' as const,
      to: getChainAddress(chainId, 'midnightMempool'),
      data: await Payload.encode(items),
      value: 0n,
    } satisfies KernelPayload,
    witness,
  };
};

/**
 * Builds the dependent step of each replacement from the tree its plan carries on that step: the
 * publication once its ratification is signed or included, checked by `validate` after a Setter
 * ratification. A dry run's Ecrecover publication carries the dry signature unverified, and its
 * Setter publication skips the check, since its root was never ratified on the chain.
 * @param parameters - Signing, the post-ratification validator, and whether the run is dry.
 * @returns The kernel's materialize effect; it throws `UnplannedPublicationError` for a step that
 * carries no tree, or an intent that names no quoter market.
 */
export const quoterMaterializer = (
  parameters: QuoterSigning &
    Readonly<{
      validate: (workflow: 'ladder' | 'bootstrap', tree: Tree, payload: Hex) => Promise<void>;
      dry: boolean;
    }>,
): KernelEffects['materialize'] => {
  return async (command: Extract<Command, { type: 'materialize' }>, signal) => {
    const witness = command.witness as TreeCreateParams | undefined;
    const [workflow] = (parseIntentId(command.intentId)?.key ?? '').split(':');
    if (witness === undefined || (workflow !== 'ladder' && workflow !== 'bootstrap'))
      throw new UnplannedPublicationError();
    const ratifier = parameters.ratifier();
    if (parameters.dry && ratifier === 'ecrecover')
      return dryEcrecover(parameters.chainId, witness);
    const tree = Tree.create(witness);
    const { validate, dry, ...signing } = parameters;
    const { materialize } = midnightPublicationPlan({
      ...signing,
      ratifier,
      tree,
      ...(!dry && { validate: (payload: Hex) => validate(workflow, tree, payload) }),
    });
    return materialize(command, signal);
  };
};
