/**
 * Node.js release lines whose built-in `node:sqlite` binds numbered
 * parameters and rolls back timestamp normalization when a SQL function
 * throws. Keep this in sync with `engines.node` in package.json.
 */
export const SUPPORTED_SQLITE_NODE_RANGE = '^22.20.0 || ^24.11.0 || >=26.0.0'

/**
 * Returns whether the given Node.js version (for example
 * `process.versions.node`) satisfies {@link SUPPORTED_SQLITE_NODE_RANGE}.
 */
export function isSupportedSqliteNodeVersion(version: string): boolean {
  const [major, minor] = version.split('.').map(Number)
  return (
    (major === 22 && minor >= 20) ||
    (major === 24 && minor >= 11) ||
    major >= 26
  )
}
