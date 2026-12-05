import type { InstanceConfiguration } from '../generated/base/types.js';
import type { Arch, Platform, SignedPlatformBuild } from '../generated/update/types.js';

export type * from '../generated/update/types.js';

export interface BuildTarget {
  platform: Platform;
  arch: Arch;
}

// Supplied by the native platform build. Both programs go into the package
// whose bytes the trusted Mac updater hashes and signs.
export interface NativeInstallComponents {
  target: BuildTarget;
  launcherPath: string;
  serviceTemplatePath: string;
}

// The service template launches this instance in its selected mode. The
// launcher reads the instance-local version pointer using the target layout.
export interface NativeLauncherInput {
  target: BuildTarget;
  instance: InstanceConfiguration;
  instanceRoot: string;
  launcherPath: string;
}

export interface ServiceInstallInput extends NativeLauncherInput {
  systemUserId: string;
  serviceTemplatePath: string;
}

export interface VersionPointerInput {
  target: BuildTarget;
  instanceRoot: string;
  versionDirectory: string;
}

export interface FirstInstallInput {
  target: BuildTarget;
  instance: InstanceConfiguration;
  instanceRoot: string;
  systemUserId: string;
  payloadDirectory: string;
  signed: SignedPlatformBuild;
  // The read-only local X9.63 anchor was enrolled from the trusted Mac. The
  // installer checks its independently confirmed fingerprint before publication.
  buildPublicKeyPath: string;
  confirmedKeyFingerprint: string;
}

export interface NativeInstallPort {
  components(target: BuildTarget): Promise<NativeInstallComponents>;
  // Atomically select the verified, published version in this instance.
  selectVersion(input: VersionPointerInput): Promise<void>;
  registerService(input: ServiceInstallInput): Promise<void>;
  startService(input: ServiceInstallInput): Promise<void>;
}

export interface FirstInstallPort {
  install(input: FirstInstallInput, native: NativeInstallPort): Promise<{ versionDirectory: string }>;
}
