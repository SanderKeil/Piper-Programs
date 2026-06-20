#!/usr/bin/env python3
# -*-coding:utf8-*-
import sys
import os
import atexit
from datetime import datetime

# Add local libs directory to sys.path
sys.path.append(os.path.join(os.path.dirname(__file__), 'libs'))

from flask import Flask, render_template, request, jsonify, Response, send_from_directory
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
record_lock = threading.Lock()
video_writer = None
is_recording = False
recording_filename = None
dynamic_reference_b64 = None

def apply_visual_prompting(frame, bbox=None, threshold=None):
    """Draw a bounding box and threshold on the frame using normalized (0-1) coords."""
    h_max, w_max = frame.shape[:2]
    if bbox is not None and getattr(bbox, 'get', None):
        x = int(float(bbox.get("x", 0)) * w_max)
        y = int(float(bbox.get("y", 0)) * h_max)
        bw = int(float(bbox.get("w", 0)) * w_max)
        bh = int(float(bbox.get("h", 0)) * h_max)
        if bw > 0 and bh > 0:
            cv2.rectangle(frame, (x, y), (x+bw, y+bh), (0, 0, 255), 4) # Neon Red
    
    if threshold is not None and getattr(threshold, 'get', None):
        x1 = int(float(threshold.get("x1", 0)) * w_max)
        y1 = int(float(threshold.get("y1", 0)) * h_max)
        x2 = int(float(threshold.get("x2", 1.0)) * w_max)
        y2 = int(float(threshold.get("y2", 0)) * h_max)
        cv2.line(frame, (x1, y1), (x2, y2), (0, 255, 0), 4) # Neon Green
    return frame

# Ensure recordings directory exists
RECORDINGS_DIR = os.path.join(os.path.dirname(__file__), 'recordings')
os.makedirs(RECORDINGS_DIR, exist_ok=True)

def init_camera():
    """Find the Brio webcam by checking /sys device names."""
    global camera
    import glob
    
    # Clean up existing before re-init
    if camera is not None:
        try:
            camera.release()
        except Exception:
            pass
        camera = None
        
    # Build a map of video device index -> name
    for devpath in sorted(glob.glob('/sys/class/video4linux/video*/name')):
        try:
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
                        return True
                    cap.release()
        except:
            continue
    print("WARNING: Brio camera not found. Video feed will be unavailable.")
    return False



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
        with record_lock:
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
    recording_filename = f'recording_{timestamp}.webm'
    filepath = os.path.join(RECORDINGS_DIR, recording_filename)
    
    # Get frame dimensions (after rotation)
    with camera_lock:
        ret, frame = camera.read()
    if not ret:
        return jsonify({'success': False, 'message': 'Cannot read from camera'}), 500
    frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    h, w = frame.shape[:2]
    
    with record_lock:
        fourcc = cv2.VideoWriter_fourcc(*'vp80')
        video_writer = cv2.VideoWriter(filepath, fourcc, 20.0, (w, h))
        is_recording = True
    
    return jsonify({'success': True, 'message': f'Recording started: {recording_filename}', 'filename': recording_filename})

@app.route('/api/stop_recording', methods=['POST'])
def stop_recording():
    global video_writer, is_recording, recording_filename
    if not is_recording:
        return jsonify({'success': False, 'message': 'Not currently recording'})
    
    with record_lock:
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

@app.route('/api/download_recording/<filename>', methods=['GET'])
def download_recording(filename):
    return send_from_directory(RECORDINGS_DIR, filename, as_attachment=True)

@app.route('/api/capture_reference', methods=['POST'])
def capture_reference():
    global dynamic_reference_b64
    if camera is None:
        init_camera()
    if camera is None:
        return jsonify({'success': False, 'message': 'Camera unavailable'}), 503

    with camera_lock:
        ret, frame = camera.read()
    if not ret:
        return jsonify({'success': False, 'message': 'Failed to read frame'}), 500

    h, w = frame.shape[:2]
    target_w = 1920
    if w > target_w:
        scale = target_w / w
        frame = cv2.resize(frame, (target_w, int(h * scale)), interpolation=cv2.INTER_AREA)

    _, jpeg_buf = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 95])
    dynamic_reference_b64 = base64.b64encode(jpeg_buf.tobytes()).decode('utf-8')
    return jsonify({'success': True, 'message': 'Dynamic reference frame captured successfully'})



# --- Gemini Vision Check ---
import base64
import time as _time
from google import genai

gemini_client = genai.Client(api_key=config.GEMINI_API_KEY)

@app.route('/api/vision_check', methods=['POST'])
def vision_check():
    """Capture a frame, send to Gemini with a prompt, return true/false."""
    t_start = _time.time()
    
    # Auto-recover camera if it disconnected
    if camera is None:
        print("[VISION CHECK] Camera is None, attempting to re-initialize...")
        init_camera()
        
    if camera is None:
        return jsonify({'success': False, 'message': 'No camera available (Attempted re-init but failed)'}), 503

    data = request.json or {}
    engine = data.get('engine', 'gemini')
    test_image = data.get('test_image', None)
    prompt = data.get('prompt', '')
    true_examples = data.get('true_examples', [])
    false_examples = data.get('false_examples', [])
    reference_image = data.get('reference_image', None)
    use_dynamic_reference = data.get('use_dynamic_reference', False)
    bbox = data.get('bbox', None)
    threshold = data.get('threshold', None)
    
    if use_dynamic_reference and dynamic_reference_b64:
        reference_image = dynamic_reference_b64
    
    if not prompt:
        return jsonify({'success': False, 'message': 'No prompt provided'}), 400

    # Capture frame
    if test_image:
        import numpy as np
        import base64
        test_bytes = base64.b64decode(test_image.split(',')[-1] if ',' in test_image else test_image)
        test_arr = np.frombuffer(test_bytes, dtype=np.uint8)
        frame = cv2.imdecode(test_arr, cv2.IMREAD_COLOR)
        ret = True
    else:
        with camera_lock:
            ret, frame = camera.read()
        
    # Second-chance recovery if frame read failed (e.g. camera unplugged mid-session)
    if not ret:
        print("[VISION CHECK] Failed to capture frame, attempting to re-initialize camera...")
        if init_camera():
            with camera_lock:
                ret, frame = camera.read()
                
    if not ret:
        return jsonify({'success': False, 'message': 'Failed to capture frame (Camera might be disconnected)'}), 500

    if not test_image:
        frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)

    # Do NOT draw visual prompting yet if we use classic_cv, 
    # to avoid thick lines severing internal pasta contour detection logic.
    if engine != 'classic_cv':
        frame = apply_visual_prompting(frame, bbox, threshold)

    # Downscale to 1080p wide to preserve fine details (like tiny gaps) without maxing out payloads
    h, w = frame.shape[:2]
    target_w = 1920
    if w > target_w:
        scale = target_w / w
        frame = cv2.resize(frame, (target_w, int(h * scale)), interpolation=cv2.INTER_AREA)

    if engine != 'classic_cv':
        # Encode with higher quality to prevent artifacting on thin objects like pasta
        _, jpeg_buf = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 95])
        b64_image = base64.b64encode(jpeg_buf.tobytes()).decode('utf-8')
        t_encode = _time.time()
        
    if engine == 'classic_cv':
        if not reference_image:
            return jsonify({'success': False, 'message': 'Classic CV Engine requires a Reference Image!'}), 400
            
        import numpy as np
        bg_bytes = base64.b64decode(reference_image.split(',')[-1] if ',' in reference_image else reference_image)
        bg_arr = np.frombuffer(bg_bytes, dtype=np.uint8)
        bg_frame = cv2.imdecode(bg_arr, cv2.IMREAD_COLOR)

        if bg_frame.shape != frame.shape:
            bg_frame = cv2.resize(bg_frame, (frame.shape[1], frame.shape[0]))
            
        gray_bg = cv2.cvtColor(bg_frame, cv2.COLOR_BGR2GRAY)
        gray_bg = cv2.GaussianBlur(gray_bg, (21, 21), 0)
        gray_curr = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        gray_curr = cv2.GaussianBlur(gray_curr, (21, 21), 0)
        
        diff = cv2.absdiff(gray_bg, gray_curr)
        thresh = cv2.threshold(diff, 25, 255, cv2.THRESH_BINARY)[1]
        thresh = cv2.dilate(thresh, None, iterations=2)
        
        hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
        lower_pasta = np.array([15, 40, 140])
        upper_pasta = np.array([45, 255, 255])
        color_mask = cv2.inRange(hsv, lower_pasta, upper_pasta)
        
        combined = cv2.bitwise_and(thresh, color_mask)
        contours, _ = cv2.findContours(combined, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        
        h_max, w_max = frame.shape[:2]
        target_y = int(float(threshold.get("y1", 0.5)) * h_max) if threshold else h_max // 2
        
        highest_y = 0
        tip_pt = None
        for c in contours:
            if cv2.contourArea(c) < 300: continue
            (x, y, w_c, h_c) = cv2.boundingRect(c)
            if y < h_max * 0.1: continue
            
            # Enforce bounding box isolation!
            if bbox:
                bx = float(bbox.get("x", 0)) * w_max
                by = float(bbox.get("y", 0)) * h_max
                bw = float(bbox.get("w", 1.0)) * w_max
                bh = float(bbox.get("h", 1.0)) * h_max
                
                # If contour is completely outside the box, ignore it
                if x > bx + bw or x + w_c < bx or y > by + bh or y + h_c < by:
                    continue
                    
            if y + h_c > highest_y:
                highest_y = y + h_c
                tip_pt = (x + w_c//2, highest_y)
                
        result = bool(highest_y > target_y)
        
        # Now draw visual prompting onto the frame for the result image
        frame = apply_visual_prompting(frame, bbox, threshold)
        
        if tip_pt:
            cv2.circle(frame, tip_pt, 15, (0, 0, 255) if result else (0, 255, 0), -1)
            
        cv2.line(frame, (0, target_y), (w_max, target_y), (0, 0, 255) if result else (0, 255, 0), 4)
        
        _, jpeg_buf = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
        b64_out = base64.b64encode(jpeg_buf.tobytes()).decode('utf-8')
        
        total_time = _time.time() - t_start
        print(f"[VISION CHECK] Classic CV OK in {total_time:.2f}s -> {result}")
        return jsonify({
            'success': True,
            'result': result,
            'raw_response': f"Local OpenCV Extractor. Tip at Y: {highest_y}, Threshold: {target_y}",
            'image': f'data:image/jpeg;base64,{b64_out}'
        })

    # Build Gemini request
    contents = []
    
    def decode_b64(data_url):
        # Strips prefix e.g. "data:image/jpeg;base64,"
        return data_url.split(',')[-1] if ',' in data_url else data_url

    # Add examples (Few-Shot)
    for b64_ex in true_examples:
        contents.append("Here is an example of what is TRUE:")
        contents.append({"inline_data": {"mime_type": "image/jpeg", "data": decode_b64(b64_ex)}})
        
    for b64_ex in false_examples:
        contents.append("Here is an example of what is FALSE:")
        contents.append({"inline_data": {"mime_type": "image/jpeg", "data": decode_b64(b64_ex)}})

    # Add Live target - Allow a quick 1-sentence deduction before answering
    if reference_image:
        contents.append("Here is Image A (Reference frame):")
        contents.append({"inline_data": {"mime_type": "image/jpeg", "data": decode_b64(reference_image)}})
        contents.append("Here is Image B (Current Live frame):")
        contents.append({"inline_data": {"mime_type": "image/jpeg", "data": b64_image}})
    else:
        contents.append({
            "inline_data": {
                "mime_type": "image/jpeg",
                "data": b64_image
            }
        })
        
    if true_examples or false_examples or reference_image:
        contents.append(f"Instruction: {prompt}\nBased on the examples above, evaluate the live image. Give a 1-sentence reasoning of what you observe, then conclude strictly with either 'FINAL: TRUE' or 'FINAL: FALSE'.")
    else:
        contents.append(f"Instruction: {prompt}\nGive a 1-sentence reasoning of what you observe, then conclude strictly with either 'FINAL: TRUE' or 'FINAL: FALSE'.")

    max_api_retries = 5
    for attempt in range(max_api_retries):
        try:
            response = gemini_client.models.generate_content(
                model=config.GEMINI_MODEL,
                contents=contents,
                config={
                    "thinking_config": {"thinking_budget": 0},  
                    "max_output_tokens": 1500,
                }
            )
            t_api = _time.time()
            raw = response.text.strip()
            raw_lower = raw.lower()
            result = 'final: true' in raw_lower

            print(f"[VISION CHECK] OK in {t_api - t_start:.2f}s (encode: {t_encode - t_start:.3f}s, API: {t_api - t_encode:.2f}s) → {raw}")

            return jsonify({
                'success': True,
                'result': result,
                'raw_response': raw,
                'image': f'data:image/jpeg;base64,{b64_image}'
            })
        except Exception as e:
            err_str = str(e).lower()
            if attempt < max_api_retries - 1 and ("503" in err_str or "429" in err_str or "high demand" in err_str or "overloaded" in err_str):
                backoff = 2.0 * (2 ** attempt)  # 2s, 4s, 8s, 16s
                print(f"[VISION CHECK] High Demand/Rate Limit on attempt {attempt+1} ({e}). Retrying in {backoff}s...")
                _time.sleep(backoff)
            elif attempt < max_api_retries - 1:
                backoff = 1.0 * (attempt + 1)
                print(f"[VISION CHECK] API failure on attempt {attempt+1} ({e}). Retrying in {backoff}s...")
                _time.sleep(backoff)
            else:
                print(f"[VISION CHECK] FAILED fully after {max_api_retries} attempts: {type(e).__name__}: {e}")
                return jsonify({'success': False, 'message': f'Gemini API error after {max_api_retries} retries: {str(e)}'}), 500


if __name__ == '__main__':
    # Auto-connect if possible
    if robot_ctrl.connect():
        robot_ctrl.start_heartbeat()
    
    # Initialize camera before starting the server
    init_camera()
    
    # use_reloader=False prevents dual-process camera conflicts
    app.run(host='0.0.0.0', port=5000, debug=True, use_reloader=False)
