import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import shutil
import subprocess
import uuid

HERE = Path(__file__).resolve().parent
PACKAGE = HERE.parents[1] / 'native/macos/key-agent'
AGENT = 'com.rawdesk.keyagent'
INSTALLER = 'com.rawdesk.keyinstall'
UPDATER = 'com.rawdesk.updater'
DESKTOP = 'com.rawdesk.desktop'
REPO = 'rawdesk/proof'
COMMIT = '1' * 40
TREE = '2' * 40


def run(*args, data=b'', ok=True, env=None, timeout=90, secret=None):
    cmd = [str(a) for a in args]
    def report(stream):
        raw = stream or b''
        return (raw.replace(secret, b'<redacted>') if secret else raw).decode(errors='replace')

    try:
        result = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired as error:
        out, err = report(error.stdout), report(error.stderr)
        raise AssertionError(f'{Path(cmd[0]).name} timed out after {timeout}s\nstdout:\n{out or "<empty>"}\nstderr:\n{err or "<empty>"}') from None
    if secret:
        assert secret not in result.stdout and secret not in result.stderr, 'Test password appeared in command output'
    if ok and result.returncode:
        raise AssertionError(f'{Path(args[0]).name} exited {result.returncode}\n{result.stdout.decode(errors="replace")}\n{result.stderr.decode(errors="replace")}')
    return result


def deny(*args, reason=None, **kw):
    r = run(*args, ok=False, **kw)
    assert r.returncode and (reason is None or reason in r.stderr.decode(errors='replace')), (args, r.returncode, r.stdout, r.stderr)
    return r


def expect_install_busy(*args):
    r = run(*args, ok=False, timeout=10)
    assert (r.returncode, r.stdout, r.stderr.strip()) == (1, b'', b'Installation or maintenance in progress'), (
        args, r.returncode, r.stdout, r.stderr)


def signature(path, identifier, rights=None):
    run('/usr/bin/codesign', '--verify', '--strict', path)
    info = run('/usr/bin/codesign', '-dvvv', path).stderr.decode()
    assert 'runtime' in re.search(r'^CodeDirectory .*$', info, re.M)[0], info
    assert re.search(r'^Identifier=(.+)$', info, re.M)[1] == identifier, info
    r = run('/usr/bin/codesign', '-d', '--entitlements', ':-', path)
    actual = plistlib.loads(r.stdout) if r.stdout else {}
    assert actual == (rights or {}), (path, actual)
    return re.search(r'^CDHash=([0-9a-f]{40})$', info, re.M)[1]


def adhoc(path, identifier, *, entitlements=None):
    options = ['--entitlements', entitlements] if entitlements else []
    run('/usr/bin/codesign', '-f', '-s', '-', '--timestamp=none', '--options', 'runtime', '-i', identifier, *options, path)
    return signature(path, identifier, plistlib.loads(entitlements.read_bytes()) if entitlements else None)


def snapshot():
    return tuple(run('/usr/bin/security', cmd, '-d', 'user').stdout for cmd in ['list-keychains', 'default-keychain'])


class Kit:
    def __init__(self, work, node):
        self.work = work
        self.pkg = work / 'key-agent'
        shutil.copytree(PACKAGE, self.pkg)
        self.template = self.pkg / 'Resources/RawDeskKeyAgent.plist'
        self.env = {**os.environ, 'CLANG_MODULE_CACHE_PATH': str(work / 'clang')}
        self.bin = work / 'tools'
        self.bin.mkdir()
        self.node = Path(node).resolve()
        assert run(self.node, '-v').stdout.startswith(b'v24.'), 'Supply Node 24 with --node'
        self.roots = []
        # The inspector and its transient-key checks exist only in this proof package.
        inspect = self.pkg / 'Sources/Inspect'
        inspect.mkdir()
        shutil.copy(HERE / 'Inspect.swift', inspect / 'main.swift')
        for source in ('Certificate.swift', 'Signing.swift', 'Presence.swift'):
            shutil.copy(self.pkg / 'Sources/RawDeskKeyAgent' / source, inspect)
        shutil.copy(self.pkg / 'Sources/RawDeskKeyInstall/Maintenance.swift', inspect)
        shutil.copy(HERE / 'SimulatedPresence.swift', inspect)
        m = self.pkg / 'Package.swift'
        s = m.read_text().replace('.target(name: "KeyAgentIPC",', '.executableTarget(name: "Inspect", dependencies: ["KeyAgentSupport"], swiftSettings: cssm),\n        .target(name: "KeyAgentIPC",')
        m.write_text(s)
        self.installer = self.copy_build('RawDeskKeyInstall', 'installer')
        self.installer_hash = adhoc(self.installer, INSTALLER)
        self.inspect = self.copy_build('Inspect', 'inspect', simulated=True)
        adhoc(self.inspect, 'com.rawdesk.proof.inspector')
        self.chain = self.bin / 'keychain'
        run('xcrun', 'clang', '-Wno-deprecated-declarations', HERE / 'keychain.c', '-framework', 'Security', '-framework', 'CoreFoundation', '-o', self.chain)
        ipc = self.pkg / 'Sources/KeyAgentIPC'
        cc = ['xcrun', 'clang', '-fblocks', '-I', ipc / 'include', HERE / 'Client.c', ipc / 'client.c', ipc / 'paths.c',
              '-framework', 'CoreFoundation', '-framework', 'Security']
        self.client = self.bin / 'client'
        run(*cc, '-o', self.client)
        self.node_probe = self.bin / 'ordinary.node'
        run(*cc, '-DNODE_PROBE', '-I', self.node.parent.parent / 'include/node', '-bundle', '-undefined', 'dynamic_lookup', '-o', self.node_probe)
        # Only the development confirmation implementation is replaced in this checkout.
        shutil.copy(HERE / 'SimulatedPresence.swift', self.pkg / 'Sources/RawDeskKeyAgent/SimulatedPresence.swift')

    def copy_build(self, product, name, simulated=False):
        flags = ['--disable-sandbox', '--package-path', self.pkg, '--scratch-path', self.work / 'swift',
                 '--cache-path', self.work / 'cache', '--config-path', self.work / 'config',
                 '--security-path', self.work / 'security', '--manifest-cache', 'none', '-Xswiftc', '-module-cache-path',
                 '-Xswiftc', self.work / 'modules', '-c', 'release']
        if simulated:
            flags += ['-Xswiftc', '-DRAWDESK_SIMULATED']
        if product == 'RawDeskKeyInstall' or simulated:
            flags += ['-Xswiftc', '-DRAWDESK_PROOF_TRACE']
        run('xcrun', 'swift', 'build', *flags, '--product', product, env=self.env, timeout=180)
        bindir = Path(run('xcrun', 'swift', 'build', *flags, '--show-bin-path', env=self.env).stdout.decode().strip())
        return Path(shutil.copy2(bindir / product, self.bin / name))

    def compile_config(self, config, name, simulated=False):
        encoded = base64.b64encode(json.dumps(config).encode()).decode()
        (self.pkg / 'Sources/RawDeskKeyAgent/Embedded.swift').write_text(f'let compiledInstanceBase64 = "{encoded}"\n')
        agent = self.copy_build('RawDeskKeyAgent', name, simulated)
        adhoc(agent, AGENT)
        return agent

    def instance(self, name, system=False, *, source=None):
        f = Fixture(self, name, system, source or (REPO, COMMIT, TREE))
        self.roots.append(f)
        if source is None:
            f.compile_agent(name)
        return f

    def clean(self):
        for f in reversed(self.roots):
            if f.launch_attempted:
                target = f'gui/{os.getuid()}/{f.label}'
                if run('/bin/launchctl', 'print', target, ok=False).returncode == 0:
                    run('/bin/launchctl', 'bootout', target)
                assert run('/bin/launchctl', 'print', target, ok=False).returncode != 0
            if f.chain.exists():
                run(self.chain, 'delete', f.root)
                assert not f.chain.exists()


class Fixture:
    def __init__(self, kit, name, system, source):
        self.k = kit
        self.id = 'proof36-' + name + '-' + uuid.uuid4().hex
        self.label = AGENT + '.' + hashlib.sha256(self.id.encode()).hexdigest()
        self.root = kit.work / self.id
        self.chain = self.root / 'Library/Keychains/test.keychain-db'
        self.chain.parent.mkdir(parents=True)
        self.template = self.root / 'proof-launchagent-template.plist'
        template = plistlib.loads(kit.template.read_bytes())
        for key, file in [('StandardOutPath', 'service.stdout'), ('StandardErrorPath', 'service.stderr')]:
            template[key] = str(self.root / file)
        self.template.write_bytes(plistlib.dumps(template))
        self.fixed = self.root / 'bin/RawDeskKeyAgent'
        self.bootstrap = self.root / 'bootstrap/bin/RawDeskUpdater'
        self.stage = self.root / 'versions/.RawDeskUpdater-staging'
        self.desktop = self.stage / 'RawDesk.app/Contents/MacOS/Desktop'
        self.layout = kit.work / (name + '.layout.json')
        self.config = kit.work / (name + '.json')
        self.system = system
        self.launch_attempted = False
        backend = 'system' if system else 'simulated'
        run(kit.installer, 'layout', self.layout, kit.work / 'RawDeskInstance.swift', self.id, self.root,
            self.chain, backend, *source)

    def compile_agent(self, name):
        run(self.k.installer, 'embed', self.layout, self.k.client, self.config, self.k.pkg / 'Sources/RawDeskKeyAgent/Embedded.swift')
        self.agent = self.k.copy_build('RawDeskKeyAgent', name + '-A', not self.system)
        self.hash = adhoc(self.agent, AGENT)

    def install_args(self, mode='install'):
        self.launch_attempted = True
        if mode == 'resume':
            return [self.k.installer, mode, self.config, self.template]
        return [self.k.installer, mode, self.config, self.agent, self.k.client, self.template]

    def client_args(self, program, role, operation, version=1, raw=False, shown=None):
        args = [program, 'raw' if raw else 'call', self.id, self.root, role, str(version), operation]
        if shown is not None:
            args.append(shown)
        return args

    def build(self, op, data=b''):
        return run(*self.client_args(self.bootstrap, 'build', op), data=data).stdout

    def code(self, items, ok=True, directory=None):
        data = json.dumps({'directory': str(directory or self.stage), 'items': items}).encode()
        args = self.client_args(self.bootstrap, 'build', 'code')
        return run(*args, data=data) if ok else deny(*args, data=data)

    def originals(self):
        return json.loads(run(self.k.inspect, 'originals', self.config).stdout)


def static_proof(kit, f):
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    prod = home / 'Library/Application Support/RawDesk/instances/prod'
    login = home / 'Library/Keychains/login.keychain-db'
    valid = json.loads(f.config.read_bytes())
    directory = kit.work / 'invalid'
    directory.mkdir()
    alias = directory / 'alias'
    alias.symlink_to(prod)
    alias_login = directory / 'login-alias'
    alias_login.symlink_to(login)
    outside = directory / 'outside'
    outside.touch()
    key_link = directory / 'link-root/Library/Keychains/test.keychain-db'
    key_link.parent.mkdir(parents=True)
    key_link.symlink_to(outside)
    cases = [
        ('prod-simulator', 'prod', prod, login, 'simulated'),
        ('prod-root', 'prod', f.root, login, 'system'),
        ('prod-keychain', 'prod', prod, f.chain, 'system'),
        ('overlap', f.id, prod, f.chain, 'simulated'),
        ('parent', f.id, prod.parent, f.chain, 'simulated'),
        ('alias', f.id, alias, f.chain, 'simulated'),
        ('login', f.id, f.root, login, 'simulated'),
        ('login-alias', f.id, f.root, alias_login, 'simulated'),
        ('outside', f.id, f.root, outside, 'simulated'),
        ('symlink', f.id, key_link.parents[2], key_link, 'simulated'),
    ]
    outputs = [directory / 'bad.json', directory / 'bad.swift']
    for name, instance, root, keychain, backend in cases:
        deny(kit.installer, 'layout', *outputs, instance, root, keychain, backend, REPO, COMMIT, TREE, reason='INSTANCE_MISMATCH')
        assert not any(p.exists() for p in outputs)
        config = dict(valid, id=instance, root=str(root), keychain=str(keychain), backend=backend)
        bad = kit.compile_config(config, 'invalid-' + name, backend == 'simulated')
        deny(bad, reason='INSTANCE_MISMATCH')
        assert not f.fixed.exists() and not f.chain.exists()
    for alternate in ['home-a', 'home-b']:
        output = directory / (alternate + '.json')
        run(kit.installer, 'layout', output, directory / 'updater.swift', 'prod', prod, 'auto', 'system', REPO, COMMIT, TREE,
            env={**os.environ, 'HOME': str(directory / alternate)})
        identity = json.loads(output.read_bytes())
        assert identity['root'] == str(prod) and identity['keychain'] == str(login)
    assert signature(kit.installer, INSTALLER) != signature(f.agent, AGENT)
    sealed = Path(shutil.copy2(f.agent, directory / 'sealed'))
    run(kit.installer, 'seal', sealed)
    signature(sealed, AGENT)
    digest = hashlib.sha256(json.dumps(valid, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    run(sealed, 'check-config', digest)
    deny(sealed, 'check-config', '0' * 64, reason='INSTANCE_MISMATCH')
    rights = directory / 'bootstrap-rights.plist'
    rights.write_bytes(plistlib.dumps({'com.apple.security.cs.allow-jit': True}))
    with_rights = Path(shutil.copy2(kit.client, directory / 'bootstrap-with-rights'))
    run('/usr/bin/codesign', '-f', '-s', '-', '--options', 'runtime', '--entitlements', rights, with_rights)
    deny(kit.installer, 'embed', f.layout, with_rights, *outputs, reason='Bootstrap updater requires empty entitlements')
    assert not any(p.exists() for p in outputs)
    print(f'PASS {len(cases)} invalid installer and embedded-agent combinations, account home, hardened installer and agent', flush=True)
    print('PASS native installer sealed and validated the compiled agent, bootstrap with a requested entitlement rejected', flush=True)

    preflight = [kit.installer, 'preflight', f.layout]
    initialize = [f.agent, 'initialize', kit.client]
    with (f.root / 'key-install.lock').open('a+b') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for command in [preflight, f.install_args(), initialize]:
            expect_install_busy(*command)
        # With the same open file description on stdin the agent can reenter.
        # The disposable keychain has not been created, so it stops at Vault.
        r = subprocess.run(initialize, stdin=lock, capture_output=True, timeout=10)
        assert r.returncode == 1 and b'instance keychain' in r.stderr, (r.stdout, r.stderr)
        expect_install_busy(*preflight)
    assert not f.chain.exists() and not f.fixed.exists()
    print('PASS preflight, install and standalone initialize report busy before opening the keychain; the inherited lock stays held', flush=True)
