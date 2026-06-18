import cv2
import sys
import glob
import os

files = glob.glob('recordings/*.mp4')
if not files:
    print("No files")
    sys.exit(0)
    
latest = max(files, key=os.path.getctime)
print("Converting", latest)

cap = cv2.VideoCapture(latest)
fps = cap.get(cv2.CAP_PROP_FPS) or 20.0
w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
out_name = latest.replace('.mp4', '.webm')
writer = cv2.VideoWriter(out_name, cv2.VideoWriter_fourcc(*'vp80'), fps, (w, h))

while True:
    ret, frame = cap.read()
    if not ret: break
    writer.write(frame)
    
cap.release()
writer.release()
print("Done converting to", out_name)
