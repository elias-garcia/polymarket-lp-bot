import EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";

/**
 * Central event bus for engine-to-engine communication.
 * Typed via BotEvents interface — emitting the wrong payload shape
 * is a compile error.
 */
export const bus = new EventEmitter<BotEvents>();
