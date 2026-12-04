"""用两版签名桌面、生产引擎和同一持钥程序验证登记、授权、撤销与取消。"""
import argparse
import hashlib
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parent / 'task-36'))
from kit import AGENT, DESKTOP, Kit, deny, run, signature, snapshot
from integration import DESKTOP_RIGHTS, item, read_acl

MACH_HEADERS = {bytes.fromhex(h) for h in (
    'feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca')}


def desktop_items(app):
    items = []
    for file in sorted([app, *app.rglob('*')], key=lambda p: (-len(p.parts), str(p))):
        if file.is_symlink():
            continue
        if file.is_file():
            with file.open('rb') as src:
                if src.read(4) not in MACH_HEADERS:
                    continue
        elif file.suffix not in ('.framework', '.app', '.xpc'):
            continue
        path = str(file.relative_to(app.parent))
        role = DESKTOP if file == app else 'com.rawdesk.component.' + hashlib.sha256(path.encode()).hexdigest()
        items.append(item(path, role, DESKTOP_RIGHTS if file.suffix == '.app' else {}))
    return items


def sign_desktop(f, app, leaf):
    # The installed bootstrap submits both inside-out plans to the same agent.
    f.code(desktop_items(app), directory=app.parent)
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', '-R=identifier "com.rawdesk.desktop" and certificate leaf = H"' + leaf + '"', app)
    return signature(app, DESKTOP, DESKTOP_RIGHTS)


def roundtrip(k, f):
    assert f.chain == f.root / 'Library/Keychains/test.keychain-db'
    print(run(k.chain, 'create', f.root, data=secrets.token_urlsafe(32).encode()).stdout.decode().strip(), flush=True)
    decision, prompt = f.root / 'proof-confirmation', f.root / 'proof-prompt'
    if f.system:
        print('请接受此临时实例的首装系统确认。随后请分别记下两版桌面另行出现的钥匙串访问授权框次数。', flush=True)
    else:
        decision.write_text('allow')
    run(*f.install_args(), timeout=180 if f.system else 90)
    leaf = f.originals()['fields']['certificateSHA1']
    assert signature(f.fixed, AGENT) == f.hash
    bundles = f.stage / 'desktop-proof'
    bundles.mkdir(parents=True)
    print(run(k.node, HERE / 'desktop-bundles.mjs', bundles, leaf, timeout=240).stdout.decode(), flush=True)
    a, b = [bundles / v / 'RawDesk.app' for v in ['0.1.0', '0.1.1']]
    hashes = [sign_desktop(f, app, leaf) for app in (a, b)]
    assert hashes[0] != hashes[1]
    print('Desktop leaf', leaf, 'CDHashes', *hashes, 'fixed agent', f.hash, flush=True)
    # The current shell derives its desktop profile from the account home passed
    # to Node. Make that path and the addon's explicit root name this same fixture.
    desktop_home = k.work / 'desktop-home'
    instances = desktop_home / 'Library/Application Support/RawDesk/instances'
    instances.parent.mkdir(parents=True)
    instances.symlink_to(k.work, target_is_directory=True)

    args = [k.node, HERE / 'desktop-engine.mjs', f.root, a, b, desktop_home]
    if f.system:
        args.append('--system-presence')
    # Inherit stdout so the operator sees each instruction before the system dialog.
    subprocess.run(args, stdin=subprocess.DEVNULL, check=True, timeout=1200 if f.system else 240)
    assert signature(f.fixed, AGENT) == f.hash
    read_acl(f, [f.hash])
    # The listener itself must refuse the ordinary executable, independently of
    # the unsigned Node process being refused by the addon's reverse pin.
    if not f.system:
        decision.write_text('allow')
        prompt.unlink()
    refused = deny(*f.client_args(k.client, 'owner', 'enroll', raw=True), timeout=10)
    assert not refused.stdout and b'XPC ' in refused.stderr, refused.stderr
    addon = b / 'Contents/Resources/native/owner-proof.node'
    node_probe = """const assert = require('node:assert/strict');
      const native = require(process.argv[1]);
      assert.rejects(native.enrollControl(), {code: 'ACCESS_DENIED'}).then(() => console.log('ACCESS_DENIED'));"""
    ordinary = run(k.node, '-e', node_probe, addon, '--instance=' + f.id, '--instance-root=' + str(f.root))
    assert ordinary.stdout.strip() == b'ACCESS_DENIED'
    if not f.system:
        assert not prompt.exists(), 'ordinary client reached owner confirmation'
    print('Ordinary raw XPC client:', refused.stderr.decode().strip(), 'ordinary Node: ACCESS_DENIED', flush=True)


def record_observations():
    observed = input('本人系统框是否与终端文字一致，且依次为 0.1.0 登记和授权、0.1.1 撤销和取消？[y/n] ').strip().lower()
    counts = input('请依次填入 0.1.0、0.1.1 另行出现的钥匙串访问授权框次数，用空格分隔（例如 0 0）。 ').split()
    assert observed in ('y', 'n') and len(counts) == 2 and all(n.isdecimal() for n in counts), '真人观察记录不完整'
    print(f'真人记录的本人确认顺序及文字符合预期={observed}。钥匙串访问授权框在 0.1.0 出现 {counts[0]} 次，在 0.1.1 出现 {counts[1]} 次。', flush=True)
    assert observed == 'y' and int(counts[1]) == 0, '真人观察与验收条件不符'


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('work_directory', type=Path)
    parser.add_argument('node')
    parser.add_argument('--system-presence', action='store_true', help='使用系统本人确认并记录现场观察，默认使用模拟确认')
    args = parser.parse_args()
    print('本次使用' + ('系统本人验证' if args.system_presence else '模拟本人确认'), flush=True)
    before = snapshot()
    try:
        with tempfile.TemporaryDirectory(prefix='owner-xpc-', dir=args.work_directory) as directory:
            kit = Kit(Path(directory).resolve(), args.node)
            try:
                roundtrip(kit, kit.instance('desktop', system=args.system_presence))
            finally:
                kit.clean()
    finally:
        assert snapshot() == before, 'User keychain search list or default changed'
        print('PASS user keychain search list and default byte-identical', flush=True)
    if args.system_presence:
        record_observations()


if __name__ == '__main__':
    main()
