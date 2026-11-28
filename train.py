import os
from ultralytics import YOLO

# Dataset config next to this script, so training runs from any checkout
# (it used to point at one Windows machine's OneDrive folder).
DATA_YAML = os.environ.get("PCB_DATA_YAML",
                           os.path.join(os.path.dirname(os.path.abspath(__file__)), "pcb.yaml"))

if __name__ == '__main__':
    print("Waking up the RTX 4060 core...")
    
    # 1. Load the pre-trained base model
    model = YOLO("yolov8n.pt")

    # 2. Train directly on your clean PKU dataset
    model.train(
        data=DATA_YAML,
        epochs=50, 
        imgsz=640,
        device=0,      # Locks execution onto your RTX 4060 GPU
        workers=0,     # Bypasses Windows multiprocessing/shared event crashes
        batch=16       # Optimized batch sizing for stable laptop VRAM
    )