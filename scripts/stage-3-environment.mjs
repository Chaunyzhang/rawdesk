// Run settings belong to this invocation. An exported small-run flag must
// never change the workload emitted by a later formal stage run.
export function setStage3Environment(phase, values, env) {
  if ((phase === 'pressure' || phase === 'capacity') && !values['native-build'])
    throw Error('--native-build is required for ' + phase);
  const bootFixture = values.small && env.RAWDESK_S3_BOOT_FIXTURE;
  for (const name of Object.keys(env)) if (name.startsWith('RAWDESK_')) delete env[name];
  if (values.small) env.RAWDESK_S3_SAMPLE = 'small';
  if (bootFixture) env.RAWDESK_S3_BOOT_FIXTURE = bootFixture;
  if (phase !== 'pressure' && phase !== 'capacity') return;
  env.RAWDESK_S3_NATIVE_BUILD = values['native-build'];
  if (values['hot-percent']) env.RAWDESK_S3_HOT_PERCENT = values['hot-percent'];
  const count = values.trees ?? (values.small ? '2' : phase === 'capacity' || values.machine === 'low' ? '20' : '50');
  env.RAWDESK_S3_TREES = count;
  return Number(count);
}
