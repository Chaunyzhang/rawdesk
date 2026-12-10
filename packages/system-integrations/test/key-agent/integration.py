import base64
import errno
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import select
import shlex
import shutil
import signal
import subprocess
import time

from kit import AGENT, COMMIT, DESKTOP, HERE, PACKAGE, REPO, UPDATER, adhoc, deny, expect_install_busy, run, signature

PUBLIC_COPIES = ('updater-installation.json', 'key-agent.cdhash', 'build-public-key.x963')
DESKTOP_RIGHTS = {'com.apple.security.cs.allow-jit': True, 'com.apple.security.cs.disable-library-validation': True}


def item(path, identifier, rights=None):
    return {'path': path, 'identifier': identifier, 'entitlements': {} if rights is None else rights}


def verify(work, point, message, signature_bytes, valid=True):
    # SubjectPublicKeyInfo for an uncompressed X9.63 point on prime256v1.
    assert len(point) == 65 and point[0] == 4
    key = work / 'verify.der'
    key.write_bytes(bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200') + point)
    sig = work / 'verify.sig'
    sig.write_bytes(signature_bytes)
    r = run('/usr/bin/openssl', 'dgst', '-sha256', '-keyform', 'DER', '-verify', key, '-signature', sig, data=message, ok=False)
    assert (r.returncode == 0) == valid, (r.stdout, r.stderr)


def read_acl(f, hashes, op='acl'):
    rows = json.loads(run(f.k.inspect, op, f.config).stdout)
    assert {r['key'] for r in rows} == {'code', 'build', 'control'}
    for row in rows:
        assert set(row['partitions']) == {'cdhash:' + h for h in hashes}
        assert row['owner'] == 'identifier "com.rawdesk.keyagent"'
    print(json.dumps(rows, ensure_ascii=False), flush=True)
    return rows


def install_clients(f):
    f.desktop.parent.mkdir(parents=True)
    app = f.stage / 'RawDesk.app'
    info = {'CFBundleIdentifier': DESKTOP, 'CFBundleExecutable': 'Desktop', 'CFBundleName': 'RawDesk',
            'CFBundleVersion': '1', 'CFBundlePackageType': 'APPL'}
    (app / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
    (f.stage / 'bin').mkdir()
    updater = f.stage / 'bin/RawDeskUpdater'
    other = f.stage / 'bin/Other'
    for path in (f.desktop, updater, other):
        shutil.copy2(f.k.client, path)
    f.code([item('bin/Other', 'com.rawdesk.proof.other'), item('bin/RawDeskUpdater', UPDATER), item('RawDesk.app', DESKTOP, DESKTOP_RIGHTS)])
    for path, role, ent in [(other, 'com.rawdesk.proof.other', {}), (updater, UPDATER, {}), (app, DESKTOP, DESKTOP_RIGHTS), (f.bootstrap, UPDATER, {})]:
        print('Signed', path.name, role, signature(path, role, ent), flush=True)
    return updater, other


def challenge(f, control, *, target='budget.limit:world:proof', lifetime=60, **patch):
    shown = hashlib.sha256(f'budget.setLimit/{target}/7'.encode()).hexdigest()
    doc = {'world': {'instanceId': f.id, 'worldId': 'proof', 'deviceId': 'local'}, 'controlId': control['controlId'],
           'request': {'operation': 'budget.setLimit', 'targetId': target, 'targetVersion': 7, 'operationDigest': shown},
           'expiresAtMs': int((time.time() + lifetime) * 1000), 'challengeId': secrets.token_hex(16), 'extra': ['future', 1]}
    doc.update(patch)
    return doc, shown


def message(doc):
    return json.dumps(doc, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()


def sign_challenge(f, control, *, target='budget.limit:world:proof', timeout=60):
    doc, shown = challenge(f, control, target=target, lifetime=timeout)
    data = message(doc)
    args = f.client_args(f.desktop, 'owner', 'confirm', shown=shown)
    sig = run(*args, data=data, timeout=timeout).stdout
    point = base64.b64decode(control['publicKey'], validate=True)
    verify(f.root, point, data, sig)
    del doc['extra']
    verify(f.root, point, message(doc), sig, False)
    return doc, args


def signing_rules(f):
    for path, identifier in [('bin/RawDeskUpdater', UPDATER), ('RawDesk.app', DESKTOP), ('bin/Other', 'com.rawdesk.proof.other')]:
        for key in ['com.apple.security.get-task-allow', 'com.apple.security.cs.allow-dyld-environment-variables']:
            f.code([item(path, identifier, {key: False})], ok=False)
    f.code([item('bin/RawDeskUpdater', UPDATER, {'com.apple.security.cs.allow-jit': True})], ok=False)
    f.code([item('RawDesk.app', DESKTOP, '<plist/>')], ok=False)
    f.code([dict(item('RawDesk.app', DESKTOP), blob='Zm9v')], ok=False)
    for path, identifier in [('bin/Other', UPDATER), ('bin/Other', DESKTOP), ('bin/RawDeskUpdater', DESKTOP),
                             ('RawDesk.app', UPDATER), ('../outside', 'com.rawdesk.other')]:
        f.code([item(path, identifier)], ok=False)
    external = f.root / 'outside'
    shutil.copy2(f.k.client, external)
    (f.stage / 'outside-link').symlink_to(external)
    original = external.read_bytes()
    f.code([item('outside-link', 'com.rawdesk.other')], ok=False)
    f.code([item('outside', 'com.rawdesk.other')], directory=f.root, ok=False)
    assert external.read_bytes() == original
    print('PASS signing paths, updater entitlements, forbidden keys and raw blocks', flush=True)


def image_check(control, updater, desktop):
    # libclang belongs to the compiler used to build the fixture. It is a
    # physical, Apple-signed file outside the client's system framework dependencies.
    path = Path(run('/usr/bin/xcrun', 'clang', '-print-file-name=libclang.dylib').stdout.decode().strip())
    assert path.is_absolute() and path.is_file(), f'Compiler did not locate libclang.dylib: {path}'
    witness = path.resolve(strict=True)
    run('/usr/bin/codesign', '--verify', '--strict', '-R=anchor apple', witness)
    clean = {k: v for k, v in os.environ.items() if not k.startswith('DYLD_')}
    requested = {**clean, 'DYLD_INSERT_LIBRARIES': str(witness)}

    def images(program, env):
        paths = run(program, 'images', env=env).stdout.decode().splitlines()
        loaded = {Path(line).resolve() for line in paths}
        assert program.resolve() in loaded, f'{program} did not report its own image'
        return loaded

    print('Checking Apple-signed image', witness, flush=True)
    for role, program, expected in [('control', control, True), ('updater', updater, False), ('desktop', desktop, False)]:
        assert witness not in images(program, clean), f'{role} already loads {witness} in its baseline'
        present = witness in images(program, requested)
        print(f'{role} {witness.name}: baseline=absent, requested={"present" if present else "absent"}', flush=True)
        assert present == expected, f'{role}: expected {witness} to be {"loaded" if expected else "absent"}'
    print('PASS image check: control loaded the witness, hardened updater and desktop excluded it', flush=True)


def local_image_check(kit):
    # The full proof takes the two clients signed by the installed key agent.
    # These disposable copies exercise the same two entitlement profiles without a keychain.
    updater = Path(shutil.copy2(kit.client, kit.bin / 'image-updater'))
    desktop = Path(shutil.copy2(kit.client, kit.bin / 'image-desktop'))
    rights = kit.work / 'image-desktop.plist'
    rights.write_bytes(plistlib.dumps(DESKTOP_RIGHTS))
    adhoc(updater, UPDATER)
    adhoc(desktop, DESKTOP, entitlements=rights)
    print('Image check on ad-hoc hardened proof clients', flush=True)
    image_check(kit.client, updater, desktop)


def independent_queues(f, control):
    fifo = f.root / 'proof-confirmation-fifo'
    prompt = f.root / 'proof-prompt'
    prompt.unlink(missing_ok=True)
    os.mkfifo(fifo)
    doc, shown = challenge(f, control)
    args = f.client_args(f.desktop, 'owner', 'confirm', shown=shown)
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as pending:
        pending.stdin.write(message(doc))
        pending.stdin.close()
        pending.stdin = None
        try:
            until = time.monotonic() + 10
            while not prompt.exists():
                assert time.monotonic() < until and pending.poll() is None, 'Owner prompt did not arrive'
                time.sleep(0.02)
            assert prompt.read_text() == f'确认 budget.setLimit，目标 budget.limit:world:proof，版本 7（实例 {f.id}）'
            manifest = b'\x00\xfeunknown schema'
            signature_bytes = run(*f.client_args(f.bootstrap, 'build', 'manifest'), data=manifest, timeout=10).stdout
            verify(f.root, (f.root / 'build-public-key.x963').read_bytes(), manifest, signature_bytes)
            assert pending.poll() is None
            with fifo.open('wb') as response:
                response.write(b'cancel')
            out, err = pending.communicate(timeout=12)
            assert pending.returncode and not out and b'OWNER_CANCELLED' in err, err
        finally:
            if pending.poll() is None:
                pending.kill()
            fifo.unlink()
    print('PASS manifest signed while confirmation waited, cancellation returned no signature', flush=True)


def denied_sender(f, executable, service, operation='manifest', *, raw=False, data=b'identity fixture', shown=None, reason=None):
    r = deny(*f.client_args(executable, service, operation, raw=raw, shown=shown), data=data, reason=reason, timeout=10)
    assert not r.stdout
    print('Rejected', executable.name, service, r.stderr.decode().strip(), flush=True)


def live_sender_controls(f, updater, control):
    doc, shown = challenge(f, control)
    cases = [('build', 'manifest', updater, None, secrets.token_bytes(32), (f.root / 'build-public-key.x963').read_bytes()),
             ('owner', 'confirm', f.desktop, shown, message(doc), base64.b64decode(control['publicKey'], validate=True))]
    for role, operation, client, digest, data, point in cases:
        reason = 'ACCESS_DENIED actual=1 required=1' if role == 'owner' else 'Connection interrupted'
        denied_sender(f, f.k.client, role, operation, raw=True, data=data, shown=digest, reason=reason)
        result = run(*f.client_args(client, role, operation, shown=digest), data=data, timeout=10)
        verify(f.root, point, data, result.stdout)
        print(f'PASS {role}: ordinary caller rejected, authorized caller signed the same bytes under its registered key', flush=True)


def hold_line(proc, timeout=10):
    ready, _, _ = select.select([proc.stdout], [], [], timeout)
    assert ready, 'Sender did not report its holding image'
    line = proc.stdout.readline()
    assert line == f'hold {proc.pid}\n'.encode(), (line, proc.pid, proc.poll())
    return proc.pid


def stop_hold(proc):
    # Closing stdin ends the holding image.
    out, err = proc.communicate(timeout=10)
    assert proc.returncode == 0 and not out and err == f'sent {proc.pid}\n'.encode(), (proc.returncode, out, err)


def send_without_reply(f, sender, role, operation, payload, then, shown=None):
    """sender queues one raw request and never reads the reply; it then execs `then`, or stays itself for '-'."""
    data = f.root / f'exec-{role}.request'
    data.write_bytes(payload)
    args = [sender, 'exec', f.id, role, operation, data, then] + ([shown] if shown else [])
    proc = subprocess.Popen([str(a) for a in args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        hold_line(proc)
    except BaseException:
        proc.kill()
        proc.communicate()
        raise
    return proc


def impostor(f, role, operation, payload, target, requirement, shown=None):
    proc = send_without_reply(f, f.k.client, role, operation, payload, target, shown)
    try:
        # The listener's own requirement now holds for the sender's PID and running image.
        run('/usr/bin/codesign', '--verify', '-R=' + requirement, proc.pid)
    except BaseException:
        proc.kill()
        proc.communicate()
        raise
    print(f'Exec {role}: ordinary sender PID {proc.pid} queued {operation}, then became {target.name}; PID satisfies {requirement}', flush=True)
    return proc


def exec_build(f, updater, requirement):
    work = f.stage / 'exec-proof'
    (work / 'hold').mkdir(parents=True)
    holds = [f'hold/h{i:03}' for i in range(600)]
    for path in holds + ['impostor-target', 'control-target', 'self-exec-target']:
        shutil.copy2(f.k.client, work / path)
    target = work / 'impostor-target'
    before = (target.read_bytes(), target.stat().st_ino)
    inodes = [(work / p).stat().st_ino for p in holds]
    signed_by_instance = '-R=' + requirement.replace(UPDATER, 'com.rawdesk.proof.exec')

    def plan(paths):
        return json.dumps({'directory': str(work), 'items': [item(p, 'com.rawdesk.proof.exec') for p in paths]}).encode()

    def settled():
        # A queued request runs right after the one before it; leave ample time, then require no signing pass.
        time.sleep(3)
        assert not any(p.name.startswith('.key-agent.') for p in f.stage.iterdir()), 'A signing pass is still running'

    # The build listener serves peers on one serial queue. An authorized
    # 600-item request keeps it busy until the sender has finished exec.
    with subprocess.Popen(f.client_args(updater, 'build', 'code'), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as holder:
        try:
            holder.stdin.write(plan(holds))
            holder.stdin.close()
            holder.stdin = None
            until = time.monotonic() + 30
            while (work / holds[0]).stat().st_ino == inodes[0]:
                assert time.monotonic() < until and holder.poll() is None, 'Authorized holding request did not start'
                time.sleep(0.005)
            started = time.monotonic()
            forged = impostor(f, 'build', 'code', plan(['impostor-target']), updater, requirement)
            try:
                done = sum((work / p).stat().st_ino != i for p, i in zip(holds, inodes))
                assert holder.poll() is None and done < len(holds), 'Build queue was free before exec finished; enlarge the holding request'
                verified = time.monotonic() - started
                out, err = holder.communicate(timeout=120)
                assert holder.returncode == 0 and not out, (holder.returncode, err)
                print(f'Build queue: exec verified after {verified:.2f}s with {done}/{len(holds)} holding items signed; '
                      f'holder finished after {time.monotonic() - started:.2f}s', flush=True)
                settled()
                assert (target.read_bytes(), target.stat().st_ino) == before, 'Impostor request changed its target'
                deny('/usr/bin/codesign', '--verify', signed_by_instance, target)
            finally:
                stop_hold(forged)
        finally:
            if holder.poll() is None:
                holder.kill()
                holder.communicate()
    # Control: the signed updater takes the same unanswered send path without exec.
    control = work / 'control-target'
    unsigned = control.read_bytes()
    sender = send_without_reply(f, updater, 'build', 'code', plan(['control-target']), '-')
    try:
        until = time.monotonic() + 10
        while control.read_bytes() == unsigned:
            assert time.monotonic() < until, 'Signed updater request without exec was not signed'
            time.sleep(0.02)
        settled()
        run('/usr/bin/codesign', '--verify', '--strict', signed_by_instance, control)
    finally:
        stop_hold(sender)
    print(f'PASS build exec: impostor target bytes and inode unchanged (sha256 {hashlib.sha256(before[0]).hexdigest()[:16]}), '
          'no instance signature; the signed updater, sending the same way without exec, got control-target signed under the instance leaf', flush=True)
    # Observation only: exec also voids a signed sender's own queued request.
    own = work / 'self-exec-target'
    own_inode = own.stat().st_ino
    sender = send_without_reply(f, updater, 'build', 'code', plan(['self-exec-target']), updater)
    try:
        settled()
    finally:
        stop_hold(sender)
    print(f'Observation: signed updater send-then-exec into itself, target signed: {own.stat().st_ino != own_inode}', flush=True)


def exec_owner(f, control, requirement):
    fifo = f.root / 'proof-confirmation-fifo'
    prompt = f.root / 'proof-prompt'
    point = base64.b64decode(control['publicKey'], validate=True)

    def text(target):
        return f'确认 budget.setLimit，目标 {target}，版本 7（实例 {f.id}）'

    def wait_prompt(target, proc):
        until = time.monotonic() + 10
        while not prompt.exists():
            assert time.monotonic() < until and proc.poll() is None, f'Owner prompt for {target} did not arrive'
            time.sleep(0.02)
        assert prompt.read_text() == text(target)
        prompt.unlink()

    def pending(target):
        doc, shown = challenge(f, control, target=target)
        proc = subprocess.Popen(f.client_args(f.desktop, 'owner', 'confirm', shown=shown), stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        proc.stdin.write(message(doc))
        proc.stdin.close()
        proc.stdin = None
        wait_prompt(target, proc)
        return proc, message(doc)

    def answer(decision):
        with fifo.open('wb') as response:
            response.write(decision)

    def unanswered(sender, target, then):
        doc, shown = challenge(f, control, target=target)
        return send_without_reply(f, sender, 'owner', 'confirm', message(doc), then, shown)

    prompt.unlink(missing_ok=True)
    os.mkfifo(fifo)
    procs = []
    try:
        # The owner listener's serial queue waits on this authorized confirmation.
        holder, _ = pending('budget.limit:node:proof-exec-hold')
        procs.append(holder)
        doc, shown = challenge(f, control, target='budget.limit:node:proof-exec-desktop')
        forged = impostor(f, 'owner', 'confirm', message(doc), f.desktop, requirement, shown)
        procs.append(forged)
        assert holder.poll() is None and not prompt.exists(), 'Owner queue was free before exec finished'
        answer(b'cancel')
        out, err = holder.communicate(timeout=12)
        assert holder.returncode and not out and b'OWNER_CANCELLED' in err, err
        time.sleep(3)
        assert not prompt.exists(), 'Impostor confirmation reached the owner prompt'
        stop_hold(forged)
        # Control 1: the signed desktop's unanswered request without exec reaches the prompt.
        sender = unanswered(f.desktop, 'budget.limit:node:proof-exec-noexec', '-')
        procs.append(sender)
        wait_prompt('budget.limit:node:proof-exec-noexec', sender)
        answer(b'cancel')
        stop_hold(sender)
        # Control 2: the ordinary production call signs and the signature verifies.
        allowed, data = pending('budget.limit:node:proof-exec-control')
        procs.append(allowed)
        answer(b'allow')
        out, err = allowed.communicate(timeout=12)
        assert allowed.returncode == 0, err
        verify(f.root, point, data, out)
        print('PASS owner exec: impostor confirmation never reached the owner prompt and returned no signature; '
              'the signed desktop reached the prompt sending the same way without exec, and its normal call verified under the control key', flush=True)
        # Observation only: the signed desktop's own send-then-exec.
        sender = unanswered(f.desktop, 'budget.limit:node:proof-exec-self', f.desktop)
        procs.append(sender)
        time.sleep(3)
        reached = prompt.exists()
        if reached:
            assert prompt.read_text() == text('budget.limit:node:proof-exec-self')
            prompt.unlink()
            answer(b'cancel')
        stop_hold(sender)
        print(f'Observation: signed desktop send-then-exec into itself, prompt reached: {reached}', flush=True)
    finally:
        if prompt.exists():
            # A request at the prompt blocks opening the FIFO; release it with cancel.
            fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
            os.write(fd, b'cancel')
            os.close(fd)
        for proc in procs:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        fifo.unlink()
        prompt.unlink(missing_ok=True)


def exec_after_send(f, updater, control):
    leaf = hashlib.sha1(base64.b64decode(f.originals()['certificate'], validate=True)).hexdigest()
    exec_build(f, updater, f'identifier "{UPDATER}" and certificate leaf = H"{leaf}"')
    exec_owner(f, control, f'identifier "{DESKTOP}" and certificate leaf = H"{leaf}"')


def resume_proof(f):
    copies = {name: (f.root / name).read_bytes() for name in PUBLIC_COPIES}
    for name in copies:
        (f.root / name).unlink()
    run(*f.install_args('resume'))
    assert all((f.root / name).read_bytes() == data for name, data in copies.items())
    (f.root / 'key-agent.cdhash').write_bytes(b'damaged')
    (f.root / 'build-public-key.x963').unlink()
    deny(*f.install_args('resume'), reason='Conflicting public copy')
    assert not (f.root / 'build-public-key.x963').exists()
    (f.root / 'key-agent.cdhash').write_bytes(copies['key-agent.cdhash'])
    run(*f.install_args('resume'))
    print('PASS originals restored all three missing public copies, conflicting copies rejected', flush=True)


def maintenance_candidates(f):
    original = json.loads(f.config.read_bytes())
    old_digest = hashlib.sha256(message(original)).hexdigest()
    run(f.agent, 'check-config', old_digest)
    hashes = {f.hash}
    candidates = []
    for name, tree in [('replacement-B', '4'), ('interrupted-C', '5')]:
        config = dict(original, commit='3' * 40, tree=tree * 40)
        descriptor = f.root / (name + '.json')
        descriptor.write_bytes(message(config))
        candidate = f.k.compile_config(config, name, not f.system)
        cdhash = signature(candidate, AGENT)
        if not f.system:
            assert b'LAContext' not in run('/usr/bin/nm', '-u', candidate).stdout, 'Simulated candidate links system owner authentication'
        assert cdhash not in hashes
        hashes.add(cdhash)
        run(candidate, 'check-config', hashlib.sha256(descriptor.read_bytes()).hexdigest())
        deny(candidate, 'check-config', old_digest, reason='INSTANCE_MISMATCH')
        candidates.append((descriptor, candidate, cdhash))
    print('PASS maintenance A/B/C have distinct CDHashes and verified descriptors for the same instance and keychain', flush=True)
    return candidates


def partition_status(stderr):
    match = re.fullmatch(rb'Sign maintenance build probe \(NSOSStatusErrorDomain (-\d+)\)\n?', stderr)
    if match and int(match[1]) in {-25293, -2147416032, -25308}:
        return int(match[1])
    return None


def partition_denial(agent, cdhash, destination):
    destination.mkdir()
    r = run(agent, 'continuity', destination, ok=False)
    status = partition_status(r.stderr)
    assert r.returncode == 1 and not r.stdout and status is not None, (agent, r.returncode, r.stdout, r.stderr)
    assert not list(destination.iterdir()), destination
    print(f'PASS {destination.name}: {cdhash} build signing OSStatus={status}, no artifacts', flush=True)


def changed_template(f):
    replacement = f.root / 'next-launchagent-template.plist'
    settings = plistlib.loads(f.template.read_bytes())
    assert settings.get('ProcessType') != 'Background'
    settings['ProcessType'] = 'Background'
    replacement.write_bytes(plistlib.dumps(settings))
    return replacement


def local_maintenance(f):
    (_, candidate, cdhash), _ = maintenance_candidates(f)
    print(run(f.k.inspect, 'maintenance-local', f.config, candidate, f.template, changed_template(f)).stdout.decode().strip(), flush=True)
    output = f.root / 'local-continuity'
    verify_maintenance_artifacts(f, cdhash, output, (f.root / 'build-public-key.x963').read_bytes(), (output / 'issuer.der').read_bytes())
    for name in ('owner-check', 'build-check'):
        deny(output / name, 'version', reason='HOST_OFFLINE', timeout=10)
    print('PASS both signed maintenance clients reported HOST_OFFLINE for an unregistered service', flush=True)


def verify_maintenance_artifacts(f, cdhash, destination, point, cert):
    assert (destination / 'build-public-key.x963').read_bytes() == point
    leaf = hashlib.sha1(cert).hexdigest()
    for name, role in [('owner-check', DESKTOP), ('build-check', UPDATER)]:
        program = destination / name
        signature(program, role)
        run('/usr/bin/codesign', '--verify', '--strict', f'-R=identifier "{role}" and certificate leaf = H"{leaf}"', program)
    record = plistlib.loads((destination / 'key-agent.cdhash').read_bytes())
    payload = f'RawDesk/key-agent.cdhash/v1\n{f.id}\n{cdhash}'.encode()
    assert record['payload'] == payload
    pub = destination / 'issuer.pem'
    pub.write_bytes(run('/usr/bin/openssl', 'x509', '-inform', 'DER', '-pubkey', '-noout', data=cert).stdout)
    sig = destination / 'cdhash.sig'
    sig.write_bytes(record['signature'])
    run('/usr/bin/openssl', 'dgst', '-sha256', '-verify', pub, '-signature', sig, data=payload)
    print(f'PASS {destination.name}: {cdhash} used original build key and issued both clients and CDHash under original certificate', flush=True)


def verify_continuity(f, agent, cdhash, destination, initial):
    destination.mkdir()
    run(agent, 'continuity', destination)
    point = base64.b64decode(initial['fields']['buildPublicKey'], validate=True)
    cert = base64.b64decode(initial['certificate'], validate=True)
    verify_maintenance_artifacts(f, cdhash, destination, point, cert)


def run_maintenance(f, descriptor, candidate, password, decision):
    assert not f.system and json.loads(descriptor.read_bytes())['backend'] == 'simulated'
    assert decision in (b'allow', b'cancel') and not (f.root / 'proof-confirmation-fifo').exists()
    prompt = f.root / 'proof-prompt'
    prompt.unlink(missing_ok=True)
    response = f.root / 'proof-confirmation'
    # Exclusive creation fails immediately if any earlier scenario left a FIFO.
    with response.open('xb') as file:
        file.write(decision)
    logs = [f.root / name for name in ('service.stdout', 'service.stderr')]
    offsets = [p.stat().st_size if p.exists() else 0 for p in logs]
    args = [f.k.installer, 'maintain', descriptor, candidate, f.template]
    print(f'Start maintain {candidate.name}: simulated {decision.decode()} from regular file, password on stdin', flush=True)
    try:
        try:
            r = subprocess.run(args, input=password + b'\n', capture_output=True, timeout=90)
        except subprocess.TimeoutExpired as error:
            out, err = [(stream or b'').replace(password, b'<redacted>').decode(errors='replace')
                        for stream in (error.stdout, error.stderr)]
            phase = next((line for line in reversed(err.splitlines()) if line.startswith('[maintenance] ')), 'starting installer')
            print(f'maintain timed out after {error.timeout}s; last stage: {phase}\nstdout:\n{out or "<empty>"}\nstderr:\n{err or "<empty>"}', flush=True)
            for path, offset in zip(logs, offsets):
                data = b''
                if path.exists():
                    with path.open('rb') as stream:
                        stream.seek(offset)
                        data = stream.read()
                print(f'launchd {path.name}: {data.replace(password, b"<redacted>").decode(errors="replace") or "<empty>"}', flush=True)
            print('Simulated prompt reached:', prompt.exists(), flush=True)
            target = f'gui/{os.getuid()}/{f.label}'
            try:
                state = subprocess.run(['/bin/launchctl', 'print', target], stdin=subprocess.DEVNULL, capture_output=True, timeout=2)
                fields = re.findall(rb'^\s*(?:state|pid|runs|last exit code|last terminating signal) = [^\n]+', state.stdout, re.M)
                print('launchctl', target, 'exit', state.returncode, ', '.join(field.strip().decode(errors='replace') for field in fields), flush=True)
            except (OSError, subprocess.TimeoutExpired):
                print('launchctl status unavailable for', target, flush=True)
            raise AssertionError('Installer maintenance timed out; captured stage and child output above') from None
        assert password not in r.stdout and password not in r.stderr, 'Maintenance disclosed the test password'
        print(f'maintain stdout:\n{r.stdout.decode(errors="replace") or "<empty>"}\nmaintain stderr:\n{r.stderr.decode(errors="replace") or "<empty>"}', flush=True)
        if decision == b'cancel':
            assert r.returncode == 1 and b'OWNER_CANCELLED' in r.stderr, r.returncode
        else:
            assert r.returncode == 0, r.returncode
        assert prompt.read_text() == f'确认持钥程序维护，目标本人控制端，实例 {f.id}'
        return r
    finally:
        response.unlink()


def maintenance(f, password, control):
    initial = f.originals()
    plist = f.root / (f.label + '.plist')
    old_plist = plist.read_bytes()
    f.template = changed_template(f)
    deny(*f.install_args('resume'), reason='Conflicting LaunchAgent registration')
    assert plist.read_bytes() == old_plist
    (descriptor, candidate, new_hash), (interrupted_descriptor, interrupted, interrupted_hash) = maintenance_candidates(f)
    for config in (descriptor, interrupted_descriptor):
        assert json.loads(run(f.k.inspect, 'originals', config).stdout) == initial
    print('PASS A/B/C resolve the same code key and certificate, signed installation and registered A hash', flush=True)
    read_acl(f, [f.hash])
    scratch = f.root / 'continuity'
    scratch.mkdir()
    for i in range(3):
        verify_continuity(f, f.agent, f.hash, scratch / f'A{i}', initial)
    partition_denial(candidate, new_hash, scratch / 'B-before-authorization')
    assert f.originals() == initial
    # Cancellation follows the grants and precedes publication of the new hash.
    run_maintenance(f, interrupted_descriptor, interrupted, password, b'cancel')
    assert f.originals() == initial and signature(f.fixed, AGENT) == f.hash
    read_acl(f, [f.hash, interrupted_hash])
    print('PASS cancelled maintenance left the original installation and fixed agent at A after granting C', flush=True)
    missing = f.root / 'build-public-key.x963'
    build_point = missing.read_bytes()
    missing.unlink()
    deny(*f.install_args('resume'), reason='Stored partition mismatch')
    assert not missing.exists()
    # A changed file and a lost file must each stop resume before republishing.
    shutil.copy2(candidate, scratch / 'new-agent')
    os.replace(scratch / 'new-agent', f.fixed)
    deny(*f.install_args('resume'), reason='Installed CDHash mismatch')
    assert not missing.exists()
    f.fixed.unlink()
    deny(*f.install_args('resume'), reason='Missing installed agent')
    assert not f.fixed.exists() and not missing.exists()
    print('PASS resume rejected extra partitions, a changed agent, and a missing agent without republishing', flush=True)
    r = run_maintenance(f, descriptor, candidate, password, b'allow')
    expected = dict(plistlib.loads(old_plist), ProcessType='Background')
    assert plistlib.loads(plist.read_bytes()) == expected
    for purpose in ['code', 'build', 'control']:
        line = next(line for line in r.stdout.decode().splitlines() if line.startswith('Authorized ' + purpose + ' '))
        assert f.hash in line and new_hash in line
    assert signature(f.fixed, AGENT) == new_hash and missing.read_bytes() == build_point
    saved = f.originals()
    assert saved['hash'] == new_hash and all(saved[name] == initial[name] for name in ['codePublicKey', 'certificate', 'installation'])
    assert (f.root / 'owner-control.json').read_bytes() == message(control)
    read_acl(f, [new_hash])
    partition_denial(f.agent, f.hash, scratch / 'A-after-retirement')
    fresh = scratch / 'B-after'
    verify_continuity(f, candidate, new_hash, fresh, initial)
    for client in ('owner-check', 'build-check'):
        run(fresh / client, 'version')
    print('PASS changed LaunchAgent template: resume preserved the old plist, maintenance installed the new plist and both pinned XPC handshakes passed after retirement', flush=True)
    verify(f.root, build_point, b'post-maintenance', f.build('manifest', b'post-maintenance'))
    enrolled = json.loads(run(*f.client_args(f.desktop, 'owner', 'enroll')).stdout)
    assert enrolled == control
    sign_challenge(f, control)
    print('PASS lost-file maintenance kept original certificate, build key and control registration; old agent denied', flush=True)


def reverse_pin(f, programs):
    target = f'gui/{os.getuid()}/{f.label}'
    plist = f.root / (f.label + '.plist')
    fake_plist = f.root / 'wrong-service.plist'
    settings = plistlib.loads(plist.read_bytes())
    # A distinct ad-hoc test responder returns a harmless version reply.
    wrong = f.k.bin / 'wrong-service'
    src = f.k.pkg.parent / 'wrong-service.c'
    shutil.copy(HERE / 'WrongService.c', src)
    run('xcrun', 'clang', '-fblocks', src, '-o', wrong)
    assert adhoc(wrong, 'com.rawdesk.proof.wrongservice') != f.hash
    settings['ProgramArguments'] = [str(wrong), f.label + '.owner', f.label + '.build']
    fake_plist.write_bytes(plistlib.dumps(settings))
    run('/bin/launchctl', 'bootout', target)
    try:
        run('/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', fake_plist)
        for p, role in programs:
            run(*f.client_args(p, role, 'version', raw=True))
            deny(*f.client_args(p, role, 'version'), reason='ACCESS_DENIED')
    finally:
        if run('/bin/launchctl', 'print', target, ok=False).returncode == 0:
            run('/bin/launchctl', 'bootout', target)
        run('/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', plist)
    print('PASS both clients refused an answering service with another CDHash', flush=True)


def confirmation_writer(fifo, installer):
    deadline = time.monotonic() + 30
    while installer.poll() is None:
        try:
            return os.fdopen(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK), 'wb')
        except OSError as error:
            if error.errno != errno.ENXIO:
                raise
        if time.monotonic() >= deadline:
            raise AssertionError('First installer did not reach owner confirmation')
        time.sleep(0.02)
    raise AssertionError(('First installer exited before confirmation', installer.returncode, installer.communicate()))


def concurrent_install(f):
    args = f.install_args()
    preflight = [f.k.installer, 'preflight', f.layout]
    fifo, prompt = f.root / 'proof-confirmation-fifo', f.root / 'proof-prompt'
    os.mkfifo(fifo)
    try:
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as first:
            try:
                with confirmation_writer(fifo, first) as decision:
                    assert prompt.read_text() == f'安装 RawDesk 实例 {f.id}，仓库 {REPO}，首提交 {COMMIT}'
                    assert f.fixed.exists() and not any((f.root / name).exists() for name in PUBLIC_COPIES)
                    expect_install_busy(*args)
                    expect_install_busy(*preflight)
                    expect_install_busy(f.fixed, 'initialize', f.k.client)
                    print('PASS overlapping install, preflight and initialize returned busy with no partial status', flush=True)
                    decision.write(b'allow')
                out, err = first.communicate(timeout=60)
                assert first.returncode == 0 and f'Installed {f.id} '.encode() in out, (first.returncode, out, err)
            finally:
                if first.poll() is None:
                    try:
                        first.communicate(timeout=10)
                    except subprocess.TimeoutExpired:
                        first.kill()
    finally:
        fifo.unlink()
        prompt.unlink(missing_ok=True)

    original = f.originals()
    assert original['hash'] == f.hash
    assert (f.root / 'updater-installation.json').read_bytes() == base64.b64decode(original['installation'], validate=True)
    assert (f.root / 'key-agent.cdhash').read_bytes() == base64.b64decode(original['cdhash'], validate=True)
    point = (f.root / 'build-public-key.x963').read_bytes()
    assert len(point) == 65 and point[0] == 4 and 'sha256:' + hashlib.sha256(point).hexdigest() == original['fields']['publicKeyRef']
    for command in [args, preflight]:
        r = deny(*command, reason='Existing installation')
        state = json.loads(r.stdout)
        assert all(state[field] is True for field in (*PUBLIC_COPIES, 'registration', 'fixed', 'codeKey', 'buildKey')), state
        assert state['controlKey'] is False and state['sourceRepository'] == REPO and state['firstCommit'] == COMMIT, state
        assert state['instanceId'] == f.id and state['registeredCDHash'] == state['installedCDHash'] == f.hash, state
    assert f.originals() == original
    print('PASS concurrent install: first installed once, contenders reported busy, later calls saw the same signed registration and all three public copies', flush=True)


def cli_owner(f):
    cli = f.stage / 'bin/rawdesk-owner'
    run('/bin/sh', PACKAGE.parent / 'owner-cli/build.sh', cli)
    identifier = 'com.rawdesk.component.' + hashlib.sha256(b'bin/rawdesk-owner').hexdigest()
    f.code([item('bin/rawdesk-owner', identifier)])
    signature(cli, identifier)

    def call(*args, packet=None):
        return json.loads(run(cli, f.id, f.root, *args, data=b'' if packet is None else message(packet)).stdout)

    decision = f.root / 'proof-confirmation'
    prompt = f.root / 'proof-prompt'
    decision.write_bytes(b'allow')
    try:
        assert call('version', '2') == {'version': 2}
        assert call('version', '1') == {'error': 'ACCESS_DENIED', 'version': 1, 'requiredVersion': 1}
        assert not prompt.exists()
        control = call('enroll')['registration']
        assert f.id in prompt.read_text()
        prompt.unlink()
        point = base64.b64decode(control['publicKey'], validate=True)
        assert control['controlId'] == 'control-' + hashlib.sha256(point).hexdigest()
        doc, _ = challenge(f, control, target='budget.limit:world:proof')
        scope = {'kind': 'world', 'scopeId': 'proof', 'currency': 'USD'}
        details = message({'method': 'budget.setLimit', 'target': doc['world'], 'expectedVersion': 7,
                           'params': {'limit': {'scope': scope, 'limit': 1250000}}})
        doc['request']['operationDigest'] = hashlib.sha256(details).hexdigest()
        challenge_bytes = message(doc)
        packet = {'challenge': challenge_bytes.decode(), 'details': details.decode()}
        sig = base64.b64decode(call('confirm', packet=packet)['signature'], validate=True)
        verify(f.root, point, challenge_bytes, sig)
        text = prompt.read_text()
        assert all(field in text for field in [f.id, '世界「proof」', '世界预算上限改为1.25 USD', '版本 7'])
        prompt.unlink()
        changed = details.replace(b'1250000', b'1250001')
        assert changed != details
        result = call('confirm', packet={**packet, 'details': changed.decode()})
        assert result['error'] == 'OWNER_DIGEST_MISMATCH' and 'signature' not in result and not prompt.exists()
        print('PASS CLI owner XPC: v2 enrollment, bound amount in prompt, original challenge signature, '
              'changed details refused before prompt and v1 denied on the same client', flush=True)
        return control
    finally:
        decision.unlink()
        prompt.unlink(missing_ok=True)


def exercise(k, f, password):
    concurrent_install(f)
    updater, other = install_clients(f)
    control = cli_owner(f)
    assert json.loads(run(*f.client_args(f.desktop, 'owner', 'enroll')).stdout) == control
    (f.root / 'owner-control.json').write_bytes(message(control))
    original = f.originals()
    assert original['hash'] == f.hash and original['fields']['firstCommit'] == COMMIT
    read_acl(f, [f.hash], 'deny')
    resume_proof(f)
    doc, args = sign_challenge(f, control)
    deny(*args, data=message(dict(doc, expiresAtMs=1)), reason='OWNER_CHALLENGE_EXPIRED')
    deny(*args, data=message(dict(doc, controlId='wrong')), reason='OWNER_KEY_UNAVAILABLE')
    deny(*args, data=message(dict(doc, world={**doc['world'], 'instanceId': 'another-instance'})), reason='INSTANCE_MISMATCH')
    deny(*args[:-1], '0' * 64, data=message(doc), reason='OWNER_DIGEST_MISMATCH')
    for p in [f.desktop, other]:
        run(*f.client_args(p, 'owner', 'version', version=2))
    deny(*f.client_args(updater, 'build', 'version', version=2), reason='PROTOCOL_UNSUPPORTED actual=1 required=2')
    run(*f.client_args(updater, 'build', 'version'))
    run(*f.client_args(f.desktop, 'owner', 'version'))
    deny(*f.client_args(updater, 'build', 'manifest'), data=b'x' * (1024 * 1024 + 1), reason='INVALID_ARGUMENT')
    independent_queues(f, control)
    signing_rules(f)
    image_check(k.client, updater, f.desktop)
    live_sender_controls(f, updater, control)
    exec_after_send(f, updater, control)
    denied_sender(f, other, 'build', raw=True)
    denied_sender(f, f.desktop, 'build', reason='CONNECTION_REJECTED')
    denied_sender(f, updater, 'owner', 'enroll', reason='ACCESS_DENIED actual=1 required=1')
    node = run(k.node, '-e', 'process.exit(require(process.argv[1])(process.argv[2]) === false ? 0 : 1)', k.node_probe, f.id, timeout=10)
    assert not node.stdout
    second = k.instance('second')
    pw = secrets.token_urlsafe(32).encode()
    run(k.chain, 'create', second.root, data=pw)
    cancelled = second.root / 'proof-confirmation'
    cancelled.write_bytes(b'cancel')
    deny(*second.install_args(), reason='OWNER_CANCELLED')
    assert second.fixed.exists() and not second.bootstrap.exists() and not (second.root / 'updater-installation.json').exists()
    deny(*second.install_args(), reason='Existing installation')
    deny(*second.install_args('resume'))
    cancelled.unlink()
    run(*second.install_args('reinstall'))
    assert second.originals()['certificate'] != original['certificate']
    denied_sender(f, second.bootstrap, 'build', raw=True)
    denied_sender(f, second.bootstrap, 'build')
    prior_second = second.originals()
    run(*second.install_args('reinstall'))
    assert second.originals()['certificate'] != prior_second['certificate'] and f.originals() == original
    reverse_pin(f, [(updater, 'build'), (f.desktop, 'owner')])
    maintenance(f, password, control)


def source_commits(work, base):
    repo = HERE.parents[3]

    def git(*args):
        return run('/usr/bin/git', '-C', repo, *args).stdout.decode().strip()

    first = git('rev-parse', '--verify', base + '^{commit}')
    next_commit = git('rev-parse', 'HEAD')
    relative = PACKAGE.relative_to(repo)
    if git('status', '--porcelain', '--', relative):
        # A sandbox may leave the reviewed sources uncommitted. Exercise a clean
        # checkout of those exact package files without touching the real index.
        origin = git('remote', 'get-url', 'origin')
        scratch = work / 'source-proof-repository'
        git('clone', '--quiet', '--shared', '--no-checkout', repo, scratch)
        repo = scratch
        git('checkout', '--quiet', '--detach', next_commit)
        shutil.rmtree(repo / relative)
        shutil.copytree(PACKAGE, repo / relative, ignore=shutil.ignore_patterns('.build', '.swiftpm'))
        git('add', '--', relative)
        git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Task-36 proof',
            '-c', 'user.email=task-36@localhost', 'commit', '--quiet', '-m', 'Disposable reviewed key-agent source')
        git('remote', 'set-url', 'origin', origin)
        next_commit = git('rev-parse', 'HEAD')
        print('Second source is a temporary proof commit of the current key-agent package', flush=True)
    assert first != next_commit, 'Select two distinct source commits for install.sh'
    trees = {ref: git('rev-parse', ref + '^{tree}') for ref in (first, next_commit)}
    return repo, first, next_commit, trees


def source_installation(k, base):
    slug = 'chaunyzhang/rawdesk'
    repo, first, next_commit, trees = source_commits(k.work, base)
    f = k.instance('source', source=(slug, first, trees[first]))
    password = secrets.token_urlsafe(32).encode()
    print(run(k.chain, 'create', f.root, data=password, secret=password).stdout.decode().strip(), flush=True)
    f.launch_attempted = True

    def invoke(mode, ref):
        print(f'install.sh {mode} {ref} tree {trees[ref]} ({f.id})', flush=True)
        result = run(PACKAGE / 'install.sh', mode, f.id, f.root, slug, ref, 'simulated', repo,
                     data=password + b'\n' if mode == 'maintain' else b'', secret=password,
                     env={**os.environ, 'TMPDIR': str(k.work)}, timeout=300)
        print(result.stdout.decode().strip(), flush=True)
        assert b'[maintenance]' not in result.stderr, 'Production installer emitted proof-only traces'

    def originals():
        return json.loads(run(k.inspect, 'originals', f.layout).stdout)

    invoke('install', first)
    initial = originals()
    fields = initial['fields']
    assert (fields['sourceRepository'], fields['firstCommit'], fields['sourceTree']) == (slug, first, trees[first])
    assert signature(f.fixed, AGENT) == initial['hash']
    bootstrap_hash = signature(f.bootstrap, UPDATER)
    point = f.root / 'build-public-key.x963'
    point.unlink()
    invoke('resume', first)
    assert point.read_bytes() == base64.b64decode(fields['buildPublicKey'], validate=True)
    invoke('maintain', next_commit)
    updated = originals()
    assert signature(f.fixed, AGENT) == updated['hash'] != initial['hash']
    assert signature(f.bootstrap, UPDATER) == bootstrap_hash
    assert all(updated[key] == initial[key] for key in ('certificate', 'installation', 'codePublicKey'))
    assert point.read_bytes() == base64.b64decode(fields['buildPublicKey'], validate=True)
    invoke('reinstall', next_commit)
    fresh = originals()
    assert fresh['fields']['firstCommit'] == next_commit and fresh['fields']['sourceTree'] == trees[next_commit]
    assert fresh['certificate'] != initial['certificate'] and signature(f.fixed, AGENT) == fresh['hash']
    signature(f.bootstrap, UPDATER)
    print('PASS install.sh installed and resumed the selected first commit, maintained with the second commit and explicitly reinstalled it', flush=True)


def first_install_retry(k):
    source = HERE.parents[3]
    repo = k.work / 'retry source'
    run('/usr/bin/git', 'clone', '--quiet', '--shared', source, repo)

    def git(*args, **kwargs):
        return run('/usr/bin/git', '-C', repo, *args, **kwargs).stdout.decode().strip()

    changes = run('/usr/bin/git', '-C', source, 'diff', 'HEAD', '--',
                  PACKAGE.relative_to(source), PACKAGE.parent.joinpath('updater').relative_to(source)).stdout
    if changes:
        git('apply', '--index', '-', data=changes)
        git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Task-36 proof',
            '-c', 'user.email=task-36@localhost', 'commit', '--quiet', '-m', 'Disposable first-install retry proof')
    slug = 'rawdesk/proof'
    git('remote', 'set-url', 'origin', f'https://github.com/{slug}.git')
    commit, tree = git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD^{tree}')
    f = k.instance('retry', source=(slug, commit, tree))
    home = k.work / 'home'
    home.mkdir()
    tools = k.work / 'retry-tools'
    tools.mkdir()
    checkout = k.work / 'failed-checkout'
    build_path = f'{k.node.parent}:{os.environ["PATH"]}'
    pnpm = shutil.which('pnpm', path=build_path)
    assert pnpm, 'Supply pnpm in PATH'
    (tools / 'pnpm').write_text(f'''#!/bin/bash
if [[ $1 == build && ! -f {shlex.quote(str(checkout))} ]]; then
    pwd -P > {shlex.quote(str(checkout))}
    echo 'Injected first-install pnpm build failure' >&2
    exit 73
fi
exec {shlex.quote(pnpm)} "$@"
''')
    # The local-source option must work without GitHub credentials or a remote fetch.
    for tool in ('git', 'gh'):
        (tools / tool).write_text('#!/bin/bash\necho "Unexpected remote build tool: $0" >&2\nexit 74\n')
    for tool in tools.iterdir():
        tool.chmod(0o700)
    env = {**os.environ, 'HOME': str(home), 'PATH': f'{tools}:{build_path}'}
    args = [f.id, f.root, slug, commit, 'simulated', repo]

    def invoke(mode, timeout):
        cmd = [PACKAGE / 'install.sh', mode, *args]
        with subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, start_new_session=True) as process:
            try:
                out, err = process.communicate(timeout=timeout)
                return process.returncode, out.decode(errors='replace'), err.decode(errors='replace')
            finally:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    current = f.root / 'current'
    supervisor = f'gui/{os.getuid()}/com.rawdesk.supervisor.{f.id}'
    stale_checkout = None
    f.launch_attempted = True
    try:
        status, out, err = invoke('first-install', timeout=600)
        assert status and 'Injected first-install pnpm build failure' in err, (status, out, err)
        for line in err.splitlines():
            if 'failed (73)' in line or 'Injected first-install' in line or 'install.sh resume' in line:
                print(line, flush=True)
        assert f.chain.is_file() and f.fixed.is_file() and f.bootstrap.is_file()
        assert not current.exists() and not current.is_symlink()
        key_files = [f.fixed, *(f.root / name for name in PUBLIC_COPIES)]
        original = [path.read_bytes() for path in key_files]
        failed_work = Path(checkout.read_text().strip()).parent
        assert failed_work.name.startswith('work.'), failed_work
        scratch = failed_work.parent
        assert scratch.parent == Path('/tmp').resolve() and scratch.name.startswith(f'rd-b-first-{os.getuid()}-'), scratch
        assert not scratch.exists(), 'Failed build left a checkout'
        assert not f.stage.exists(), 'Failed build left a staged version'
        scratch.mkdir(mode=0o700)
        stale_checkout = failed_work / 'source'
        stale_checkout.mkdir(parents=True)
        (stale_checkout / 'interrupted').write_text('stale checkout')
        stale_checkout.chmod(0o500)
        f.stage.mkdir()
        (f.stage / 'interrupted').write_text('stale staged build')
        f.stage.chmod(0o500)

        retry_hint = next((line for line in err.splitlines() if 'install.sh resume' in line), '')
        status, out, err = invoke('resume', timeout=600)
        assert status == 0, (status, out, err)
        print(out.strip(), flush=True)
        assert current.is_symlink() and current.is_dir(), 'resume did not publish current'
        assert shlex.split(retry_hint) == [str(PACKAGE / 'install.sh'), 'resume', *map(str, args)], retry_hint
        assert not f.bootstrap.exists() and not f.stage.exists() and not scratch.exists()
        manifest = json.loads((current / 'build-manifest.json').read_bytes())['manifest']
        assert (manifest['sourceRepository'], manifest['sourceCommit'], manifest['sourceTree']) == (slug, commit, tree)
        assert [path.read_bytes() for path in key_files] == original
        assert (f.root / 'bin/rawdesk-launcher').is_file()
        run('/bin/launchctl', 'print', supervisor)

        selected = current.readlink()
        status, out, err = invoke('resume', timeout=180)
        assert status == 0, (status, out, err)
        assert current.readlink() == selected and not f.bootstrap.exists()
        run('/bin/launchctl', 'print', supervisor)
        print('PASS same instance published the original signed source, reused its keys and registered launchd', flush=True)
        print('PASS failed checkout and stale staging removed; resume with current only restores key files', flush=True)
    finally:
        try:
            if run('/bin/launchctl', 'print', supervisor, ok=False).returncode == 0:
                run('/bin/launchctl', 'bootout', supervisor)
            # bootout returns before launchd drops the label; wait for it to go.
            for _ in range(50):
                if run('/bin/launchctl', 'print', supervisor, ok=False).returncode != 0:
                    break
                time.sleep(0.2)
            else:
                raise AssertionError(f'{supervisor} still registered after bootout')
        finally:
            if f.stage.is_dir():
                f.stage.chmod(0o700)
            if stale_checkout is not None and scratch.is_dir():
                if stale_checkout.is_dir():
                    stale_checkout.chmod(0o700)
                shutil.rmtree(scratch)


def system_fixture(k):
    f = k.instance('human', system=True)
    assert json.loads(f.config.read_bytes())['backend'] == 'system' and f.id != 'prod'
    assert b'OBJC_CLASS_$_LAContext' in run('/usr/bin/nm', '-u', f.agent).stdout
    return f


def system_presence(k):
    f = system_fixture(k)
    run(k.chain, 'create', f.root, data=secrets.token_urlsafe(32).encode())
    print(f'1/5 请在系统框确认首装临时实例 {f.id}。', flush=True)
    run(*f.install_args(), timeout=180)
    print('PASS 1/5 系统确认后生成首装登记', flush=True)
    install_clients(f)
    print('2/5 请确认登记本实例的本人控制端。', flush=True)
    control = json.loads(run(*f.client_args(f.desktop, 'owner', 'enroll'), timeout=180).stdout)
    point = base64.b64decode(control['publicKey'], validate=True)
    assert len(point) == 65 and point[0] == 4 and control['controlId'] == 'control-' + hashlib.sha256(point).hexdigest()
    print('PASS 2/5 控制端号与登记公钥匹配', flush=True)
    for step, target in [(3, 'budget.limit:node:proof-budget-1'), (4, 'budget.limit:node:proof-budget-2')]:
        print(f'{step}/5 请确认 budget.setLimit，目标 {target}，版本 7。', flush=True)
        sign_challenge(f, control, target=target, timeout=180)
        print(f'PASS {step}/5 {target} 的完整挑战已用登记公钥验签', flush=True)
    print('5/5 目标 budget.limit:node:proof-budget-cancel，请在系统框点取消。', flush=True)
    doc, shown = challenge(f, control, target='budget.limit:node:proof-budget-cancel', lifetime=180)
    result = deny(*f.client_args(f.desktop, 'owner', 'confirm', shown=shown), data=message(doc), reason='OWNER_CANCELLED', timeout=180)
    assert not result.stdout, 'Cancelled system operation returned signature bytes'
    print('PASS 5/5 OWNER_CANCELLED，返回 0 字节签名', flush=True)
