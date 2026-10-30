import { PaymentStatus } from './enums.js';

export declare const VALID_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>>;
export declare const TERMINAL_STATES: readonly PaymentStatus[];
export declare const SLOT_OCCUPYING_STATES: readonly PaymentStatus[];
export declare function isValidTransition(from: PaymentStatus, to: PaymentStatus): boolean;
export declare function isTerminal(status: PaymentStatus): boolean;
export declare function occupiesSlot(status: PaymentStatus): boolean;
