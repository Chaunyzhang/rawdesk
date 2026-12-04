import type { InstalledSkillVersion, SkillRef } from '@rawdesk/contracts/organization';

type RowRef = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type Reader = { readRow(ref: RowRef): Row | undefined };

export const skillPackageRef = (packageId: string) => ({ domain: 'extensions.skillPackage', id: packageId });

export function currentSkillVersion(tx: Reader, packageId: string): SkillRef | undefined {
  return tx.readRow(skillPackageRef(packageId))?.value as SkillRef | undefined;
}

export function publishSkillVersion(
  tx: Reader, versionRef: RowRef, version: InstalledSkillVersion, updating: boolean,
) {
  const ref = skillPackageRef(version.packageId);
  const current = tx.readRow(ref);
  if (updating && !current) return { error: 'NOT_FOUND' } as const;
  if ((!updating && current) || tx.readRow(versionRef)) return { error: 'WRITE_CONFLICT' } as const;

  const expectedVersion = current?.version ?? 0;
  return {
    rows: [
      { ref: versionRef, expectedVersion: 0, next: { version: 1, value: version } },
      { ref, expectedVersion, next: { version: expectedVersion + 1,
        value: { packageId: version.packageId, version: version.version } } },
    ],
  };
}
