import time
import sys
import os
sys.path.append(os.path.join(os.path.dirname(__file__), 'libs'))
from piper_sdk import *

def test_timeout():
    piper = C_PiperInterface_V2("can0")
    piper.ConnectPort()
    piper.EnableArm(7)
    
    print("Enabling and sending MotionCtrl_2 for 2 seconds...")
    start = time.time()
    while time.time() - start < 2:
        piper.MotionCtrl_2(0x01, 0x00, 100, 0x00)
        # piper.EndPoseCtrl(...) # Maybe needed?
        time.sleep(0.01)
        
    print("Stopped sending commands. Monitoring status for 5 seconds...")
    start = time.time()
    while time.time() - start < 5:
        status_wrapper = piper.GetArmStatus()
        status_msg = status_wrapper.arm_status
        ctrl_mode = status_msg.ctrl_mode.value if hasattr(status_msg.ctrl_mode, 'value') else status_msg.ctrl_mode
        print(f"Time: {time.time() - start:.2f}, Mode: {ctrl_mode}")
        time.sleep(0.1)

if __name__ == "__main__":
    test_timeout()
