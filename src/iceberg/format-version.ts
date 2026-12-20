/** Supported Iceberg table format versions and feature introduction points. */
export const minimumIcebergFormatVersion = 1;
export const defaultIcebergFormatVersion = 2;
export const columnDefaultsFormatVersion = 3;
export const spatialFormatVersion = 3;
export const fileAndConstraintsFormatVersion = 4;

export type IcebergFormatVersion =
  | typeof minimumIcebergFormatVersion
  | typeof defaultIcebergFormatVersion
  | typeof columnDefaultsFormatVersion
  | typeof fileAndConstraintsFormatVersion;
export type UpgradeableIcebergFormatVersion = Exclude<
  IcebergFormatVersion,
  typeof minimumIcebergFormatVersion
>;

export const supportedIcebergFormatVersions: readonly IcebergFormatVersion[] = [
  minimumIcebergFormatVersion,
  defaultIcebergFormatVersion,
  columnDefaultsFormatVersion,
  fileAndConstraintsFormatVersion,
];

export const upgradeableIcebergFormatVersions:
readonly UpgradeableIcebergFormatVersion[] = [
  defaultIcebergFormatVersion,
  columnDefaultsFormatVersion,
  fileAndConstraintsFormatVersion,
];

const supportedFormatVersionSet: ReadonlySet<number> = new Set(
  supportedIcebergFormatVersions,
);
const upgradeableFormatVersionSet: ReadonlySet<number> = new Set(
  upgradeableIcebergFormatVersions,
);

export function isSupportedIcebergFormatVersion(
  version: number,
): version is IcebergFormatVersion {
  return supportedFormatVersionSet.has(version);
}

export function isUpgradeableIcebergFormatVersion(
  version: number,
): version is UpgradeableIcebergFormatVersion {
  return upgradeableFormatVersionSet.has(version);
}
