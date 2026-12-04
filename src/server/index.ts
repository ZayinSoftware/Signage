import { createSignageModuleRuntime } from "./runtime.js";

/**
 * Signage's compiled server entrypoint.
 *
 * `id` and `version` are build-artifact identity markers and must match `ekklesia.module.json`
 * exactly; Core verifies both before this module is allowed to register anything (ADR 0006). The
 * runtime itself is built by a factory (`./runtime.ts`) so a test can construct a fresh one rather
 * than exercising a shared singleton's leftovers.
 */
export default createSignageModuleRuntime().definition;
