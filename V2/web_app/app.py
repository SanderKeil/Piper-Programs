#!/usr/bin/env python3
# -*-coding:utf8-*-
import sys
import os
import atexit
from datetime import datetime

# Add local libs directory to sys.path
sys.path.append(os.path.join(os.path.dirname(__file__), 'libs'))

from flask import Flask, render_template, request, jsonify, Response
import cv2
import threading
from robot_controller import RobotController
import config

app = Flask(__name__)

# Initialize Controller
robot_ctrl = RobotController()

# Initialize Camera
# Only init in the reloader's child process (or when not using debug reloader)
camera = None
camera_lock = threading.Lock()
video_writer = None
is_recording = False
recording_filename = None

# Ensure recordings directory exists
RECORDINGS_DIR = os.path.join(os.path.dirname(__file__), 'recordings')
os.makedirs(RECORDINGS_DIR, exist_ok=True)

def init_camera():
    """Find the Brio webcam by checking /sys device names."""
    global camera
    import glob
    # Build a map of video device index -> name
    for devpath in sorted(glob.glob('/sys/class/video4linux/video*/name')):
        idx = int(devpath.split('video')[2].split('/')[0])
        with open(devpath) as f:
            name = f.read().strip()
        if 'brio' in name.lower():
            cap = cv2.VideoCapture(idx)
            if cap.isOpened():
                ret, _ = cap.read()
                if ret:
                    camera = cap
                    print(f"Camera initialized: {name} on /dev/video{idx}")
                    return
                cap.release()
    print("WARNING: Brio camera not found. Video feed will be unavailable.")



def cleanup():
    print("Shutting down...")
    robot_ctrl.stop_heartbeat()
    if camera is not None:
        camera.release()
        print("Camera released.")

atexit.register(cleanup)

@app.route('/')
def index():
    return render_template('index.html')

@app.route('/joints')
def joints():
    return render_template('joints.html')

@app.route('/api/connect_can', methods=['POST'])
def connect_can():
    # Ensure connection
    if not robot_ctrl.piper:
        if not robot_ctrl.connect():
             return jsonify({'success': False, 'message': 'Failed to initialize robot on CAN'}), 500
    
    # Start heartbeat if not running
    robot_ctrl.start_heartbeat()
    
    return jsonify({'success': True, 'message': 'CAN connection established'})

@app.route('/api/enable_can', methods=['POST'])
def enable_can():
    if not robot_ctrl.piper:
         return jsonify({"success": False, "message": "Robot not connected"}), 500
         
    success, msg = robot_ctrl.enable_can_mode()
    if success:
        return jsonify({"success": True, "message": msg})
    else:
        return jsonify({"success": False, "message": msg}), 500

@app.route('/api/current_state', methods=['GET'])
def get_current_state():
    state = robot_ctrl.get_state()
    if not state:
        return jsonify({'success': False, 'message': 'Robot not connected'})
    
    # Process into frontend friendly format if needed
    # The controller returns raw integers for safety, we convert here for display API
    # Or strict forwarding. Let's do conversion here to match old API.
    
    try:
        j = state['joints']
        p = state['end_pose']
        
        return jsonify({
            'success': True,
            'joints': {
                'j1': j['j1'] / 1000.0,
                'j2': j['j2'] / 1000.0,
                'j3': j['j3'] / 1000.0,
                'j4': j['j4'] / 1000.0,
                'j5': j['j5'] / 1000.0,
                'j6': j['j6'] / 1000.0
            },
            'gripper': state['gripper'] / 1000.0,
            'end_pose': {
                'x': p['x'] / 1000.0,
                'y': p['y'] / 1000.0,
                'z': p['z'] / 1000.0,
                'rx': p['rx'] / 1000.0,
                'ry': p['ry'] / 1000.0,
                'rz': p['rz'] / 1000.0
            },
            'meta': state['meta']
        })
    except Exception as e:
         return jsonify({'success': False, 'message': str(e)}), 500

@app.route('/api/move', methods=['POST'])
def move_pose():
    if not robot_ctrl.piper:
        return jsonify({'success': False, 'message': 'Robot not connected'})

    try:
        data = request.json
        # Convert inputs (mm/deg) to robot units (x1000)
        pose = [
            int(float(data.get('x', 0)) * 1000),
            int(float(data.get('y', 0)) * 1000),
            int(float(data.get('z', 0)) * 1000),
            int(float(data.get('rx', 0)) * 1000),
            int(float(data.get('ry', 0)) * 1000),
            int(float(data.get('rz', 0)) * 1000)
        ]
        
        speed = int(data.get('speed', config.DEFAULT_SPEED))
        speed = max(0, min(100, speed))
        
        robot_ctrl.update_pose_target(pose, speed)
        
        # Handle gripper if present in payload
        if 'gripper' in data:
            g_val = int(float(data.get('gripper', 0)) * 1000)
            effort = int(data.get('effort', config.DEFAULT_GRIPPER_EFFORT)) # Use config default
            robot_ctrl.update_gripper(g_val, effort)
            
        return jsonify({'success': True}) # Changed message to match snippet
    except Exception as e:
        return jsonify({'success': False, 'message': str(e)}), 500

@app.route('/api/stop', methods=['POST'])
def stop_robot():
    if not robot_ctrl.piper:
        return jsonify({'success': False, 'message': 'Robot not connected'})
    
    success, msg = robot_ctrl.stop()
    if success:
        return jsonify({'success': True, 'message': msg})
    else:
        return jsonify({'success': False, 'message': msg}), 500

@app.route('/api/move_joints', methods=['POST'])
def move_joints():
    if not robot_ctrl.piper:
        return jsonify({'success': False, 'message': 'Robot not connected'})

    try:
        data = request.json
        joints = [
            int(float(data.get('j1', 0)) * 1000),
            int(float(data.get('j2', 0)) * 1000),
            int(float(data.get('j3', 0)) * 1000),
            int(float(data.get('j4', 0)) * 1000),
            int(float(data.get('j5', 0)) * 1000),
            int(float(data.get('j6', 0)) * 1000)
        ]
        
        speed = int(data.get('speed', config.DEFAULT_SPEED))
        
        # Check for linear Move mode override
        move_mode = int(data.get('move_mode', config.MOVE_MODE_JOINT))
        
        if move_mode == config.MOVE_MODE_LINEAR:
             # This endpoint was overloaded in old app to handle linear moves too? 
             # Let's keep logic simple: if linear requested, we expect end_pose
             end_pose_in = data.get('end_pose')
             if end_pose_in:
                 target_end_pose = [int(float(v)*1000) for v in end_pose_in]
                 robot_ctrl.current_move_config["move_mode"] = config.MOVE_MODE_LINEAR
                 robot_ctrl.update_pose_target(target_end_pose, speed)
             else:
                 return jsonify({'success': False, 'message': 'Linear mode requires end_pose'}), 400
        else:
            robot_ctrl.update_joint_target(joints, speed)
        
        if 'gripper' in data:
             g_val = int(float(data.get('gripper', 0)) * 1000)
             eff = int(data.get('effort', config.DEFAULT_GRIPPER_EFFORT))
             robot_ctrl.update_gripper(g_val, eff)

        return jsonify({'success': True, 'message': 'Joint command sent'})
    except Exception as e:
        return jsonify({'success': False, 'message': str(e)}), 500

@app.route('/api/move_gripper', methods=['POST'])
def move_gripper():
    if not robot_ctrl.piper:
        return jsonify({'success': False, 'message': 'Robot not connected'})

    try:
        data = request.json
        gripper = int(data.get('gripper', 0)) * 1000
        effort = int(data.get('effort', config.DEFAULT_GRIPPER_EFFORT))
        
        robot_ctrl.update_gripper(gripper, effort)
        
        return jsonify({'success': True, 'message': 'Gripper command sent'})
    except Exception as e:
        return jsonify({'success': False, 'message': str(e)}), 500

def generate_frames():
    """Generator that yields MJPEG frames from the camera."""
    global video_writer
    while True:
        if camera is None:
            break
        with camera_lock:
            success, frame = camera.read()
        if not success:
            break
        frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
        # Write frame to video file if recording
        if is_recording and video_writer is not None:
            video_writer.write(frame)
        ret, buffer = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if not ret:
            continue
        yield (b'--frame\r\n'
               b'Content-Type: image/jpeg\r\n\r\n' + buffer.tobytes() + b'\r\n')

@app.route('/api/video_feed')
def video_feed():
    if camera is None:
        return jsonify({'success': False, 'message': 'No camera available'}), 503
    return Response(generate_frames(),
                    mimetype='multipart/x-mixed-replace; boundary=frame')

@app.route('/api/start_recording', methods=['POST'])
def start_recording():
    global video_writer, is_recording, recording_filename
    if camera is None:
        return jsonify({'success': False, 'message': 'No camera available'}), 503
    if is_recording:
        return jsonify({'success': False, 'message': 'Already recording'})
    
    timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')
    recording_filename = f'recording_{timestamp}.mp4'
    filepath = os.path.join(RECORDINGS_DIR, recording_filename)
    
    # Get frame dimensions (after rotation)
    with camera_lock:
        ret, frame = camera.read()
    if not ret:
        return jsonify({'success': False, 'message': 'Cannot read from camera'}), 500
    frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    h, w = frame.shape[:2]
    
    fourcc = cv2.VideoWriter_fourcc(*'mp4v')
    video_writer = cv2.VideoWriter(filepath, fourcc, 20.0, (w, h))
    is_recording = True
    
    return jsonify({'success': True, 'message': f'Recording started: {recording_filename}', 'filename': recording_filename})

@app.route('/api/stop_recording', methods=['POST'])
def stop_recording():
    global video_writer, is_recording, recording_filename
    if not is_recording:
        return jsonify({'success': False, 'message': 'Not currently recording'})
    
    is_recording = False
    if video_writer is not None:
        video_writer.release()
        video_writer = None
    
    saved_file = recording_filename
    recording_filename = None
    return jsonify({'success': True, 'message': f'Recording saved: {saved_file}', 'filename': saved_file})

@app.route('/api/recording_status', methods=['GET'])
def recording_status():
    return jsonify({
        'success': True,
        'is_recording': is_recording,
        'filename': recording_filename
    })



if __name__ == '__main__':
    # Auto-connect if possible
    if robot_ctrl.connect():
        robot_ctrl.start_heartbeat()
    
    # Initialize camera before starting the server
    init_camera()
    
    # use_reloader=False prevents dual-process camera conflicts
    app.run(host='0.0.0.0', port=5000, debug=True, use_reloader=False)
