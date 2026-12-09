export * from '@noble/ed25519';
// Compatibility alias: the legacy `noble-ed25519` package exposed the extended
// point class as `Point`; @noble/ed25519 v2 calls it ExtendedPoint. Both expose
// BASE/multiply/fromHex/add/toRawBytes used across this codebase.
export { ExtendedPoint as Point } from '@noble/ed25519';
