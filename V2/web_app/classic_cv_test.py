import cv2
import numpy as np

def test_classic_cv(video_path, threshold_y_ratio=0.5):
    cap = cv2.VideoCapture(video_path)
    fps = cap.get(cv2.CAP_PROP_FPS)
    if fps == 0: fps = 30
    
    ret, frame = cap.read()
    if not ret: return
    frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    h_max, w_max = frame.shape[:2]
    threshold_y = int(h_max * threshold_y_ratio)

    fourcc = cv2.VideoWriter_fourcc(*'mp4v')
    out = cv2.VideoWriter('output_cv.mp4', fourcc, fps, (w_max, h_max))

    # Pasta is typically pale yellow / whitish. We can set a broad HSV range for pasta.
    # Light yellow/white in HSV:
    # H: 10-40 (yellowish), S: 50-255 (saturation), V: 150-255 (bright)
    lower_pasta = np.array([15, 40, 140])
    upper_pasta = np.array([45, 255, 255])

    frame_idx = 0
    bg_sub = cv2.createBackgroundSubtractorMOG2(history=100, varThreshold=50, detectShadows=False)

    while True:
        ret, frame = cap.read()
        if not ret: break
        
        frame = cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
        
        # 1. Background subtraction mask
        fg_mask = bg_sub.apply(frame)
        fg_mask = cv2.erode(fg_mask, None, iterations=1)
        fg_mask = cv2.dilate(fg_mask, None, iterations=3)
        
        # 2. Color mask
        hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
        color_mask = cv2.inRange(hsv, lower_pasta, upper_pasta)
        
        # Combine masks: must be moving AND pasta colored
        combined_mask = cv2.bitwise_and(fg_mask, color_mask)
        
        contours, _ = cv2.findContours(combined_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        
        highest_y = 0
        tip_pt = None
        
        for c in contours:
            if cv2.contourArea(c) < 300: continue
            (x, y, w, h) = cv2.boundingRect(c)
            # ignore motion at the very top (the robot arm moving down)
            if y < h_max * 0.1: continue
            
            if y + h > highest_y:
                highest_y = y + h
                tip_pt = (x + w//2, highest_y)

        # Draw line
        color = (0, 255, 0)
        crossed = False
        if tip_pt and highest_y > threshold_y:
            color = (0, 0, 255)
            crossed = True
            cv2.circle(frame, tip_pt, 15, (0, 0, 255), -1)

        cv2.line(frame, (0, threshold_y), (w_max, threshold_y), color, 4)
        cv2.putText(frame, f"CROSSED: {crossed}", (50, 100), cv2.FONT_HERSHEY_SIMPLEX, 2, color, 5)
        
        out.write(frame)
        frame_idx += 1

    cap.release()
    out.release()
    print("Done writing output_cv.mp4")

if __name__ == "__main__":
    test_classic_cv("recordings/recording_20260617_203851.webm", 0.6)
