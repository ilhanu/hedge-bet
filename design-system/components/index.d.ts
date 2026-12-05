import type * as React from 'react';
type Tone = 'neutral' | 'hedge' | 'long' | 'short' | 'paper' | 'devnet' | 'warn' | 'danger';
type IconName = 'arrow-up' | 'arrow-down' | 'check' | 'x' | 'clock' | 'alert' | 'info' | 'question' | 'shield' | 'external' | 'wallet' | 'refresh' | 'die';
type AmountKind = 'observed' | 'projected' | 'minimum' | 'maximum' | 'paper';
interface Action { label: string; onClick?: () => void; icon?: IconName; variant?: ButtonProps['variant'] }

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> { variant?: 'primary' | 'secondary' | 'quiet' | 'danger'; size?: 'md' | 'sm'; icon?: IconName; block?: boolean; /** Disables the button and shows this reason under it. */ disabledReason?: string }
export declare function Button(props: ButtonProps): React.ReactElement;
export interface IconProps { name: IconName; size?: number; label?: string; className?: string }
export declare function Icon(props: IconProps): React.ReactElement;
export interface BadgeProps { tone?: Tone; icon?: IconName | false; children?: React.ReactNode }
export declare function Badge(props: BadgeProps): React.ReactElement;
export interface AmountProps { value: number | string | null; unit?: string; kind?: AmountKind; decimals?: number; signed?: boolean; prefix?: string; tag?: boolean }
export declare function Amount(props: AmountProps): React.ReactElement;
export interface ModeBannerProps { mode?: 'mixed' | 'fixture' | 'paired'; perpNote?: string; hedgeNote?: string }
export declare function ModeBanner(props: ModeBannerProps): React.ReactElement;
export interface NoticeProps { tone?: 'info' | 'warn' | 'danger' | 'hedge'; title: React.ReactNode; children?: React.ReactNode; action?: Action; icon?: IconName }
export declare function Notice(props: NoticeProps): React.ReactElement;
export interface WalletChipProps { address?: string; cluster?: 'devnet' | 'mainnet' | 'localnet'; session?: 'signed-in' | 'signed-out' | 'expired'; mismatch?: boolean; onConnect?: () => void }
export declare function WalletChip(props: WalletChipProps): React.ReactElement;
export interface Market { title: string; rule: string; source: string; observation: string; cutoff: string; depthOk: boolean; depthFor?: string; eligible?: boolean; reason?: string; termsVersion?: string; resolver?: string; asset?: string; window?: string }
export interface MarketCardProps { market: Market; selected?: boolean; onSelect?: () => void }
export declare function MarketCard(props: MarketCardProps): React.ReactElement;
export interface TimeLadderProps { now: number; events: { key: 'quote' | 'entry' | 'cutoff' | 'observation' | string; label: string; at: number }[] }
export declare function TimeLadder(props: TimeLadderProps): React.ReactElement;
export interface EmptyStateProps { title: string; children?: React.ReactNode; action?: Action }
export declare function EmptyState(props: EmptyStateProps): React.ReactElement;
export interface SideToggleProps { value: 'long' | 'short'; onChange?: (side: 'long' | 'short') => void; label?: string }
export declare function SideToggle(props: SideToggleProps): React.ReactElement;
export interface AmountFieldProps { label: string; unit?: string; value?: string; onChange?: React.ChangeEventHandler<HTMLInputElement>; placeholder?: string; hint?: string; error?: string }
export declare function AmountField(props: AmountFieldProps): React.ReactElement;
export interface LegRow { label: string; value: number | string; unit?: string; kind?: AmountKind; decimals?: number; note?: string }
export interface LegBreakdownProps { legs: { kind: 'perp' | 'hedge'; mode: 'paper' | 'devnet' | 'fixture'; title: string; rows: LegRow[] }[]; totals?: { label: string; value: number; unit: string; kind?: AmountKind; decimals?: number }[] }
export declare function LegBreakdown(props: LegBreakdownProps): React.ReactElement;
export interface ScenarioGridProps { scenarios: { title: string; note?: string; perp: number | string; hedge: number | string; tone?: 'danger' }[]; perpHead?: string; hedgeHead?: string; footnote?: string }
export declare function ScenarioGrid(props: ScenarioGridProps): React.ReactElement;
export type IntentState = 'awaiting-wallet' | 'submitted' | 'confirmed' | 'finalized-verifying' | 'verified' | 'rejected' | 'expired' | 'failed' | 'unknown';
export interface IntentTrackerProps { state: IntentState; title?: string; intentId?: string; signature?: string; cluster?: string; explorerUrl?: string; times?: Partial<Record<'awaiting-wallet' | 'submitted' | 'confirmed' | 'verified', string>>; onAction?: () => void }
export declare function IntentTracker(props: IntentTrackerProps): React.ReactElement;
export type PositionStatus = 'open' | 'closing' | 'hedge-only' | 'perp-only' | 'awaiting-resolution' | 'claimable' | 'no-payout' | 'claimed' | 'closed';
export interface PositionCardProps { position: { side: 'long' | 'short'; /** Leg eyebrows; default 'Perp · paper' and 'Hedge · devnet'. */ perpLabel?: string; hedgeLabel?: string; status: PositionStatus; market: string; perp: { lots: number; size?: string; pnl?: number }; hedge: { tokens: number; outcome?: 'YES' | 'NO'; payout?: number }; evidenceAt?: string; warning?: { title: string; body: string }; warningTone?: 'warn' | 'danger'; actions?: { label: string; variant?: ButtonProps['variant']; onClick?: () => void; disabledReason?: string }[] } }
export declare function PositionCard(props: PositionCardProps): React.ReactElement;
export interface ActivityRowProps { time: string; action: string; status: string; tone?: Tone; legs?: { mode: 'paper' | 'devnet' | 'fixture'; value: number; unit: string; kind?: AmountKind; decimals?: number }[]; signature?: string; cluster?: string; explorerUrl?: string; fee?: string; guidance?: string }
export declare function ActivityRow(props: ActivityRowProps): React.ReactElement;
declare global { interface Window { HedgeBet: { Button: typeof Button; Icon: typeof Icon; Badge: typeof Badge; Amount: typeof Amount; ModeBanner: typeof ModeBanner; Notice: typeof Notice; WalletChip: typeof WalletChip; MarketCard: typeof MarketCard; TimeLadder: typeof TimeLadder; EmptyState: typeof EmptyState; SideToggle: typeof SideToggle; AmountField: typeof AmountField; LegBreakdown: typeof LegBreakdown; ScenarioGrid: typeof ScenarioGrid; IntentTracker: typeof IntentTracker; PositionCard: typeof PositionCard; ActivityRow: typeof ActivityRow } } }
