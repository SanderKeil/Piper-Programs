import sys
import subprocess
sys.path.append('/home/sander/piper-control-program/piper_sdk_demo/V2/web_app/libs')
from piper_sdk import C_PiperInterface_V2

def main():
    import os
    import argparse
    # Ensure script is run as root for CAN configuration
    if os.geteuid() != 0:
        print('Error: This script must be run as root to configure the CAN interface.', file=sys.stderr)
        sys.exit(1)

    parser = argparse.ArgumentParser(description='Connect to CAN interface with optional bitrate')
    parser.add_argument('--bitrate', type=int, default=1000000,
                        help='CAN bitrate in bits per second (default: 1000000)')
    args = parser.parse_args()

    # Bring up CAN interface with specified bitrate
    try:
        subprocess.run(['ip', 'link', 'set', 'can0', 'up', 'type', 'can', 'bitrate', str(args.bitrate)], check=True)
        print(f'CAN interface can0 set to {args.bitrate} bps and brought up')
    except subprocess.CalledProcessError as e:
        print(f'Failed to configure CAN interface: {e}', file=sys.stderr)
        sys.exit(1)

    # Initialize Piper SDK on CAN bus
    try:
        p = C_PiperInterface_V2('can0')
        p.ConnectPort()
        print('CAN interface connected successfully')
    except Exception as e:
        print(f'Failed to connect to CAN interface: {e}', file=sys.stderr)
        sys.exit(1)

if __name__ == '__main__':
    main()
