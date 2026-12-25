export function esc(value: unknown): string;
export function relTime(iso: string, nowMs?: number): string;
export function stamp(iso: string, nowDate?: Date): string;
export function formatLockRemaining(iso: string, nowMs?: number): string;
export function initials(name: string): string;
export function agentHue(agent: { name: string; model: string; tool: string }): number;
export function computeDagLayers<T extends { id: string; depends_on: string[] }>(tasks: T[]): T[][];
