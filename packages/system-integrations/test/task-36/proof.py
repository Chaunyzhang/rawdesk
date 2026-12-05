#!/usr/bin/env python3
"""Run in the macOS user's Aqua session. The only keychains used are disposable."""
import argparse
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
from kit import Kit, run, snapshot, static_proof


def main():
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    p.add_argument('--work-dir', type=Path, default=Path(tempfile.gettempdir()))
    p.add_argument('--node', default=shutil.which('node'))
    mode = p.add_mutually_exclusive_group()
    mode.add_argument('--local-only', action='store_true', help='check instance setup, image loading and maintenance with transient keys')
    mode.add_argument('--system-presence', action='store_true', help='start with five interactive steps in a separate non-prod instance')
    mode.add_argument('--first-install-retry', action='store_true', help='fail one bootstrap build, then finish the same installation')
    p.add_argument('--install-base', metavar='COMMIT', help='also run install.sh from this clean commit through maintenance at the current revision')
    args = p.parse_args()
    print('Automatic proof uses simulated owner confirmation. Interactive system-presence proof:',
          'requested' if args.system_presence else 'off', flush=True)
    before = snapshot()
    try:
        with tempfile.TemporaryDirectory(prefix='rawdesk-proof36-', dir=args.work_dir) as temporary:
            kit = Kit(Path(temporary).resolve(), args.node)
            try:
                if args.first_install_retry:
                    from integration import first_install_retry
                    first_install_retry(kit)
                    return
                if args.system_presence:
                    from integration import system_presence
                    system_presence(kit)
                first = kit.instance('first')
                static_proof(kit, first)
                if args.local_only:
                    from integration import local_image_check, local_maintenance, system_fixture
                    local_image_check(kit)
                    local_maintenance(first)
                    system_fixture(kit)
                    print('PASS non-prod system-presence agent built with LAContext; interactive steps reserved for --system-presence', flush=True)
                else:
                    from integration import exercise, source_installation
                    password = secrets.token_urlsafe(32).encode()
                    result = run(kit.chain, 'create', first.root, data=password)
                    print(result.stdout.decode().strip(), flush=True)
                    exercise(kit, first, password)
                    if args.install_base:
                        source_installation(kit, args.install_base)
            finally:
                kit.clean()
    finally:
        assert snapshot() == before, 'user search list or default keychain changed'
        print('PASS user keychain search list and default are byte-identical', flush=True)


if __name__ == '__main__':
    main()
