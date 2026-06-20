// Global state
console.log("MAIN.JS LOADED v6");
let latestPose = null;
let latestJoints = null;
let latestGripper = 0;
let poseList = []; // Nested structure: { type: 'pose'|'gripper'|'folder', children: [], ... }
let isPlaying = false;
let dragSrcPath = null; // Track path of dragged item: [index, subindex, ...]
let clipboard = null;   // For cut/copy/paste (Array of items)
let selectionSet = new Set(); // Set of JSON path strings
let undoStack = [];
let redoStack = [];

// --- Interactive Graphical Overlay Layer ---
window.VisionOverlay = {
    svg: null,
    activeItem: null,
    dragging: null,

    init() {
        this.svg = document.getElementById('vision-overlay');
        if (!this.svg) return;

        this.svg.addEventListener('mousedown', (e) => {
            if (!this.activeItem) return;
            const target = e.target;
            if (target.classList.contains('drag-handle')) {
                this.dragging = {
                    type: target.getAttribute('data-type'),
                    point: target.getAttribute('data-point')
                };
            }
        });

        document.addEventListener('mousemove', (e) => {
            if (!this.dragging || !this.activeItem) return;
            const rect = this.svg.getBoundingClientRect();
            let px = (e.clientX - rect.left) / rect.width;
            let py = (e.clientY - rect.top) / rect.height;
            px = Math.max(0, Math.min(1, px));
            py = Math.max(0, Math.min(1, py));

            if (this.dragging.type === 'bbox' && this.activeItem.bbox) {
                const box = this.activeItem.bbox;
                if (this.dragging.point === 'tl') {
                    const br_x = box.x + box.w;
                    const br_y = box.y + box.h;
                    box.x = Math.min(px, br_x - 0.02);
                    box.y = Math.min(py, br_y - 0.02);
                    box.w = br_x - box.x;
                    box.h = br_y - box.y;
                } else if (this.dragging.point === 'br') {
                    box.w = Math.max(px - box.x, 0.02);
                    box.h = Math.max(py - box.y, 0.02);
                }
            } else if (this.dragging.type === 'threshold' && this.activeItem.threshold) {
                const ln = this.activeItem.threshold;
                if (this.dragging.point === 'p1') {
                    ln.x1 = px; ln.y1 = py;
                } else if (this.dragging.point === 'p2') {
                    ln.x2 = px; ln.y2 = py;
                }
            }
            this.render();
        });

        document.addEventListener('mouseup', () => {
            if (this.dragging) {
                this.dragging = null;
                saveState();
            }
        });
    },

    attach(item) {
        this.activeItem = item;
        this.render();
    },

    render() {
        if (!this.svg) return;
        this.svg.innerHTML = '';
        if (!this.activeItem || this.activeItem.type !== 'vision_check') return;

        const item = this.activeItem;
        const rect = this.svg.getBoundingClientRect();
        if (rect.width === 0) return;

        const createEl = (tag, attrs) => {
            const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (let [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
            return el;
        };

        if (item.use_bbox && item.bbox) {
            const box = item.bbox;
            const x = box.x * rect.width, y = box.y * rect.height;
            const w = box.w * rect.width, h = box.h * rect.height;

            this.svg.appendChild(createEl('rect', {
                x, y, width: w, height: h,
                stroke: 'red', 'stroke-width': '4', fill: 'none'
            }));

            this.svg.appendChild(createEl('circle', {
                cx: x, cy: y, r: '12', fill: 'red', opacity: '0.8',
                class: 'drag-handle', 'data-type': 'bbox', 'data-point': 'tl',
                style: 'pointer-events: auto; cursor: nwse-resize;'
            }));

            this.svg.appendChild(createEl('circle', {
                cx: x + w, cy: y + h, r: '12', fill: 'red', opacity: '0.8',
                class: 'drag-handle', 'data-type': 'bbox', 'data-point': 'br',
                style: 'pointer-events: auto; cursor: nwse-resize;'
            }));
        }

        if (item.use_threshold && item.threshold) {
            const ln = item.threshold;
            const x1 = ln.x1 * rect.width, y1 = ln.y1 * rect.height;
            const x2 = ln.x2 * rect.width, y2 = ln.y2 * rect.height;

            this.svg.appendChild(createEl('line', {
                x1, y1, x2, y2, stroke: '#00ff00', 'stroke-width': '4'
            }));

            this.svg.appendChild(createEl('circle', {
                cx: x1, cy: y1, r: '12', fill: '#00ff00', opacity: '0.8',
                class: 'drag-handle', 'data-type': 'threshold', 'data-point': 'p1',
                style: 'pointer-events: auto; cursor: move;'
            }));

            this.svg.appendChild(createEl('circle', {
                cx: x2, cy: y2, r: '12', fill: '#00ff00', opacity: '0.8',
                class: 'drag-handle', 'data-type': 'threshold', 'data-point': 'p2',
                style: 'pointer-events: auto; cursor: move;'
            }));
        }
    }
};
window.addEventListener('load', () => window.VisionOverlay.init());

// --- Thumbnail Queue ---
let thumbnailQueue = [];
let isProcessingThumbnails = false;

function processThumbnailQueue() {
    if (thumbnailQueue.length === 0) {
        isProcessingThumbnails = false;
        return;
    }
    isProcessingThumbnails = true;

    // Use requestAnimationFrame to ensure we run AFTER DOM updates and don't block
    requestAnimationFrame(() => {
        // Process one per frame to keep UI smooth
        // Check if queue empty again just in case
        if (thumbnailQueue.length === 0) {
            isProcessingThumbnails = false;
            return;
        }

        const item = thumbnailQueue.shift();
        if (item && window.Piper3D && item.joints) {

            // Check if thumbnail already exists (maybe generated by duplicate queue entry?)
            if (!item._thumbnail) {
                const url = window.Piper3D.generateThumbnail(item.joints, 0);
                item._thumbnail = url;
            }

            // Update DOM
            if (item._id) {
                const img = document.getElementById(`thumb-${item._id}`);
                if (img) img.src = item._thumbnail;
            }
        }

        // Loop
        processThumbnailQueue();
    });
}

// --- Undo/Redo ---

function saveState() {
    // Deep clone poseList
    const state = JSON.parse(JSON.stringify(poseList));
    undoStack.push(state);
    if (undoStack.length > 50) undoStack.shift(); // Limit history
    redoStack = []; // Clear redo on new action
}

function undo() {
    if (undoStack.length === 0) return;
    const currentState = JSON.parse(JSON.stringify(poseList));
    redoStack.push(currentState);

    poseList = undoStack.pop();
    selectionSet.clear(); // Clear selection to avoid invalid paths
    renderPoseList();
    console.log("Undo performed");
}

function redo() {
    if (redoStack.length === 0) return;
    const currentState = JSON.parse(JSON.stringify(poseList));
    undoStack.push(currentState);

    poseList = redoStack.pop();
    selectionSet.clear();
    renderPoseList();
    console.log("Redo performed");
}

// --- Tab Logic ---
function switchTab(tabId) {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.tab === tabId) btn.classList.add('active');
    });
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
        if (content.id === tabId) content.classList.add('active');
    });
}

// --- Status Polling ---
async function pollState() {
    try {
        const response = await fetch('/api/current_state');
        const result = await response.json();
        if (result.success) {
            const j = result.joints;
            const p = result.end_pose;
            const g = result.gripper || 0;

            latestPose = p;
            latestJoints = [j.j1, j.j2, j.j3, j.j4, j.j5, j.j6];
            latestGripper = g;

            // UI Update
            const setVal = (id, val) => {
                const el = document.getElementById(id);
                if (el) el.value = val.toFixed(3);
            };

            setVal('fb_j1', j.j1);
            setVal('fb_j2', j.j2);
            setVal('fb_j3', j.j3);
            setVal('fb_j4', j.j4);
            setVal('fb_j5', j.j5);
            setVal('fb_j6', j.j6);

            // Update 3D
            if (window.Piper3D) {
                window.Piper3D.update([j.j1, j.j2, j.j3, j.j4, j.j5, j.j6], g);
            }

            // Status Badge Update
            if (result.meta) {
                const badge = document.getElementById('robot-status-badge');
                if (badge) {
                    const mode = result.meta.ctrl_mode;
                    if (mode === 1) {
                        badge.textContent = 'CAN Control';
                        badge.className = 'status-badge status-can';
                    } else if (mode === 2) {
                        badge.textContent = 'Teaching';
                        badge.className = 'status-badge status-teach';
                    } else if (mode === 0) {
                        badge.textContent = 'Standby';
                        badge.className = 'status-badge status-standby';
                    } else {
                        badge.textContent = 'Status: ' + mode;
                        badge.className = 'status-badge status-offline';
                    }
                }
            }
        }
    } catch (e) {
        console.error("Fetch error", e);
    }
    setTimeout(pollState, 100);
}

// --- Control Functions ---

function updateEffortDisplay() {
    const val = document.getElementById('gripper-effort').value;
    document.getElementById('effort-val').textContent = (val / 1000).toFixed(1) + ' N';
}

async function moveGripper(val, effortInput = null) {
    const statusEl = document.getElementById('status');
    statusEl.textContent = 'Sending gripper command...';

    const elSlider = document.getElementById('gripper');
    const elLabel = document.getElementById('gripper-val');

    if (elSlider && elSlider.value != val) elSlider.value = val;
    if (elLabel) elLabel.textContent = val;

    const effort = effortInput !== null ? effortInput : parseInt(document.getElementById('gripper-effort').value);

    try {
        const response = await fetch('/api/move_gripper', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ gripper: parseInt(val), effort: effort })
        });
        const result = await response.json();
        if (result.success) {
            statusEl.textContent = 'Gripper moved';
            statusEl.className = 'success';
        } else {
            statusEl.textContent = 'Error: ' + result.message;
            statusEl.className = 'error';
        }
    } catch (err) {
        console.error(err);
    }
}

function setGripper(val) {
    moveGripper(val);
}

function moveGripperFromSlider() {
    const val = document.getElementById('gripper').value;
    document.getElementById('gripper-val').textContent = val;
    moveGripper(val);
}

async function getCurrentPose() {
    try {
        const response = await fetch('/api/current_state');
        const result = await response.json();
        if (result.success) {
            const p = result.end_pose;
            document.getElementById('ep_x').value = p.x.toFixed(2);
            document.getElementById('ep_y').value = p.y.toFixed(2);
            document.getElementById('ep_z').value = p.z.toFixed(2);
            document.getElementById('ep_rx').value = p.rx.toFixed(2);
            document.getElementById('ep_ry').value = p.ry.toFixed(2);
            document.getElementById('ep_rz').value = p.rz.toFixed(2);

            const j = result.joints;
            document.getElementById('j1').value = j.j1.toFixed(2);
            document.getElementById('j2').value = j.j2.toFixed(2);
            document.getElementById('j3').value = j.j3.toFixed(2);
            document.getElementById('j4').value = j.j4.toFixed(2);
            document.getElementById('j5').value = j.j5.toFixed(2);
            document.getElementById('j6').value = j.j6.toFixed(2);
        }
    } catch (e) {
        console.error(e);
    }
}

async function enableCANControl() {
    const statusEl = document.getElementById('status');
    statusEl.textContent = 'Enabling CAN Control...';
    try {
        const response = await fetch('/api/enable_can', { method: 'POST' });
        const result = await response.json();
        if (result.success) {
            statusEl.textContent = 'Switched to CAN Control';
            statusEl.className = 'success';
        } else {
            statusEl.textContent = 'Error: ' + result.message;
            statusEl.className = 'error';
        }
    } catch (err) {
        console.error(err);
        statusEl.textContent = 'Network Error';
        statusEl.className = 'error';
    }
}

async function moveEndPose() {
    const statusEl = document.getElementById('status');
    statusEl.textContent = 'Sending pose command...';
    statusEl.className = '';

    const data = {
        x: parseFloat(document.getElementById('ep_x').value),
        y: parseFloat(document.getElementById('ep_y').value),
        z: parseFloat(document.getElementById('ep_z').value),
        rx: parseFloat(document.getElementById('ep_rx').value),
        ry: parseFloat(document.getElementById('ep_ry').value),
        rz: parseFloat(document.getElementById('ep_rz').value)
    };

    try {
        const response = await fetch('/api/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const result = await response.json();
        if (result.success) {
            statusEl.textContent = 'Pose command sent';
            statusEl.className = 'success';
        } else {
            statusEl.textContent = 'Error: ' + result.message;
            statusEl.className = 'error';
        }
    } catch (err) {
        statusEl.textContent = 'Network Error: ' + err.message;
        statusEl.className = 'error';
    }
}

async function moveJoints() {
    const statusEl = document.getElementById('status');
    statusEl.textContent = 'Sending command...';
    statusEl.className = '';

    const data = {
        j1: parseFloat(document.getElementById('j1').value),
        j2: parseFloat(document.getElementById('j2').value),
        j3: parseFloat(document.getElementById('j3').value),
        j4: parseFloat(document.getElementById('j4').value),
        j5: parseFloat(document.getElementById('j5').value),
        j6: parseFloat(document.getElementById('j6').value)
    };

    try {
        const response = await fetch('/api/move_joints', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });

        const result = await response.json();

        if (result.success) {
            statusEl.textContent = 'Command sent successfully';
            statusEl.className = 'success';
        } else {
            statusEl.textContent = 'Error: ' + result.message;
            statusEl.className = 'error';
        }
    } catch (err) {
        statusEl.textContent = 'Network Error: ' + err.message;
        statusEl.className = 'error';
    }
}

async function moveToPose(pose) {
    const statusEl = document.getElementById('status');
    statusEl.textContent = `Moving to ${pose.name}...`;

    const data = {
        j1: pose.joints[0],
        j2: pose.joints[1],
        j3: pose.joints[2],
        j4: pose.joints[3],
        j5: pose.joints[4],
        j6: pose.joints[5],
        speed: pose.speed || 50,
        move_mode: pose.move_mode || 0x01,
        end_pose: pose.end_pose
    };

    try {
        const response = await fetch('/api/move_joints', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const result = await response.json();
        if (result.success) {
            statusEl.textContent = `Reached ${pose.name}`;
            statusEl.className = 'success';
        } else {
            statusEl.textContent = 'Error: ' + result.message;
            statusEl.className = 'error';
        }
    } catch (err) {
        console.error(err);
    }
}

// --- Sequencer Logic (Revised for Features) ---

// Helper to find node by path
function getNodeByPath(path) {
    let list = poseList;
    for (let i = 0; i < path.length - 1; i++) {
        list = list[path[i]].children;
    }
    return list[path[path.length - 1]];
}

// Helper to remove node by path
function removeNodeByPath(path) {
    let list = poseList;
    for (let i = 0; i < path.length - 1; i++) {
        list = list[path[i]].children;
    }
    const removed = list.splice(path[path.length - 1], 1)[0];
    return removed;
}

// Helper to insert node at path
function insertNodeAtPath(path, node) {
    let list = poseList;
    for (let i = 0; i < path.length - 1; i++) {
        list = list[path[i]].children;
    }
    list.splice(path[path.length - 1], 0, node);
}

// Append to folder at path
function appendToFolder(path, node) {
    const folder = getNodeByPath(path);
    if (folder.type === 'folder') {
        if (!folder.children) folder.children = [];
        folder.children.push(node);
    }
}

// --- CRUD Operations ---

function addFolder() {
    const folder = {
        type: 'folder',
        name: 'New Folder',
        children: [],
        collapsed: false
    };

    // Add to key selected folder/item
    // Logic similar to addToCurrentContext
    saveState();
    if (selectionSet.size > 0) {
        const paths = Array.from(selectionSet).map(s => JSON.parse(s)).sort((a, b) => {
            for (let i = 0; i < Math.min(a.length, b.length); i++) {
                if (a[i] !== b[i]) return a[i] - b[i];
            }
            return a.length - b.length;
        });
        const lastMethod = paths[paths.length - 1]; // Use last selected

        const selected = getNodeByPath(lastMethod);
        if (selected.type === 'folder') {
            selected.children.push(folder);
            selected.collapsed = false;
        } else {
            // Insert after selected
            const parentPath = lastMethod.slice(0, -1);
            const idx = lastMethod[lastMethod.length - 1];
            insertNodeAtPath([...parentPath, idx + 1], folder);
        }
    } else {
        poseList.push(folder);
    }
    renderPoseList();
}

function capturePose() {
    const j1 = parseFloat(document.getElementById('fb_j1').value) || 0;
    const j2 = parseFloat(document.getElementById('fb_j2').value) || 0;
    const j3 = parseFloat(document.getElementById('fb_j3').value) || 0;
    const j4 = parseFloat(document.getElementById('fb_j4').value) || 0;
    const j5 = parseFloat(document.getElementById('fb_j5').value) || 0;
    const j6 = parseFloat(document.getElementById('fb_j6').value) || 0;
    const gripper = parseInt(document.getElementById('gripper').value) || 0;
    // const effort = parseInt(document.getElementById('gripper-effort').value) || 1000;

    const pose = {
        type: 'pose',
        name: `Pose`,
        joints: [j1, j2, j3, j4, j5, j6],
        end_pose: latestPose ? [latestPose.x, latestPose.y, latestPose.z, latestPose.rx, latestPose.ry, latestPose.rz] : [0, 0, 0, 0, 0, 0],
        speed: 50,
        duration: 2000,
        move_mode: 0x01
    };

    addToCurrentContext(pose);
}

function addGripperAction(val) {
    const effort = parseInt(document.getElementById('gripper-effort').value) || 1000;
    const action = {
        type: 'gripper',
        name: val > 50 ? 'Gripper Open' : 'Gripper Close',
        value: val,
        effort: effort,
        speed: 100,
        duration: 500
    };
    addToCurrentContext(action);
}

function addCaptureReference() {
    addToCurrentContext({
        type: 'capture_reference',
        name: '📸 Capture Reference',
        duration: 500
    });
}

function addVisionCheck() {
    const item = {
        type: 'vision_check',
        name: 'Vision Check',
        prompt: '',
        retry_delay: 2000,
        max_retries: 10,
        true_examples: [],
        false_examples: [],
        duration: 0
    };
    addToCurrentContext(item);
}

async function testVisionCheck(item, resultEl) {
    if (!item.prompt) {
        resultEl.textContent = '⚠ No prompt set';
        resultEl.style.color = '#f0ad4e';
        return;
    }
    resultEl.textContent = '⏳ Checking...';
    resultEl.style.color = '#aaa';
    try {
        const res = await fetch('/api/vision_check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                engine: item.engine || 'gemini',
                prompt: item.prompt,
                true_examples: item.true_examples || [],
                false_examples: item.false_examples || [],
                reference_image: item.reference_image || null,
                use_dynamic_reference: item.use_dynamic_reference || false,
                bbox: item.use_bbox ? item.bbox : null,
                threshold: item.use_threshold ? item.threshold : null
            })
        });
        const data = await res.json();
        if (data.success) {
            resultEl.textContent = data.result ? '✅ TRUE' : '❌ FALSE';
            resultEl.style.color = data.result ? '#5cb85c' : '#d9534f';
            resultEl.title = `Raw: ${data.raw_response}`;
        } else {
            resultEl.textContent = '⚠ ' + data.message;
            resultEl.style.color = '#f0ad4e';
        }
    } catch (e) {
        resultEl.textContent = '⚠ Request failed';
        resultEl.style.color = '#d9534f';
    }
}

// Helper to resize image to max 640px width before saving (to keep sequence file small)
function resizeImageBase64(file, callback) {
    const reader = new FileReader();
    reader.onload = function (e) {
        const img = new Image();
        img.onload = function () {
            const canvas = document.createElement('canvas');
            let width = img.width;
            let height = img.height;
            const maxWidth = 640;

            if (width > maxWidth) {
                height = Math.round((height * maxWidth) / width);
                width = maxWidth;
            }

            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            // returning as jpeg quality 0.7 for optimal size
            callback(canvas.toDataURL('image/jpeg', 0.7));
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function addToCurrentContext(item) {
    saveState();
    if (selectionSet.size > 0) {
        // Find the "last" selected item to append after/inside
        // Sort normal order to find last item
        const paths = Array.from(selectionSet).map(s => JSON.parse(s)).sort((a, b) => {
            for (let i = 0; i < Math.min(a.length, b.length); i++) {
                if (a[i] !== b[i]) return a[i] - b[i];
            }
            return a.length - b.length;
        });
        const lastMethod = paths[paths.length - 1]; // Use last selected

        const selected = getNodeByPath(lastMethod);
        if (selected.type === 'folder') {
            if (!selected.children) selected.children = [];
            selected.children.push(item);
            selected.collapsed = false;
        } else {
            // Insert after
            const parentPath = lastMethod.slice(0, -1);
            const idx = lastMethod[lastMethod.length - 1];
            insertNodeAtPath([...parentPath, idx + 1], item);
        }
    } else {
        poseList.push(item);
    }
    renderPoseList();
}

// --- Clipboard ---

// --- Clipboard ---

function selectItem(path, event = null) {
    const pathStr = JSON.stringify(path);

    // Multi-select logic
    if (event && (event.ctrlKey || event.metaKey)) {
        if (selectionSet.has(pathStr)) {
            selectionSet.delete(pathStr);
        } else {
            selectionSet.add(pathStr);
        }
    } else {
        // Single select (clear others)
        selectionSet.clear();
        selectionSet.add(pathStr);
    }
    updateSelectionStyles();

    if (window.VisionOverlay) {
        if (selectionSet.size === 1) {
            const pathArr = JSON.parse(Array.from(selectionSet)[0]);
            let curr = poseList;
            let item = null;
            for (let i = 0; i < pathArr.length; i++) {
                item = curr[pathArr[i]];
                if (item && item.children) curr = item.children;
            }
            if (item && item.type === 'vision_check') {
                window.VisionOverlay.attach(item);
            } else {
                window.VisionOverlay.attach(null);
            }
        } else {
            window.VisionOverlay.attach(null);
        }
    }
}

function updateSelectionStyles() {
    document.querySelectorAll('.pose-item').forEach(li => {
        // Reset border logic (keeping folder structure in mind)
        // If it's a folder-header, we still might target its border.
        li.style.border = "1px solid #444";

        // If selected
        if (li.dataset.path && selectionSet.has(li.dataset.path)) {
            li.style.border = "2px solid var(--secondary-color)";
        }
    });
}

// Helper to get selected paths sorted for safe deletion (reverse order)
function getSortedSelection() {
    return Array.from(selectionSet).map(s => JSON.parse(s)).sort((a, b) => {
        // Sort by length first (deeper first), then index descending
        if (a.length !== b.length) return b.length - a.length;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return b[i] - a[i]; // Descending
        }
        return 0;
    });
}

function cutSelection() {
    if (selectionSet.size === 0) return;
    saveState();
    try {
        const paths = getSortedSelection();
        clipboard = [];
        paths.forEach(p => {
            clipboard.push(removeNodeByPath(p));
        });
        // Selection is now invalid, clear it
        selectionSet.clear();
        renderPoseList();
        console.log("Cut items to clipboard:", clipboard);
    } catch (e) { console.error("Cut failed", e); }
}

function copySelection() {
    if (selectionSet.size === 0) return;
    try {
        const paths = getSortedSelection();
        clipboard = [];
        // Note: For copy, order doesn't matter as much for safety, but consistent order is good.
        // However, we want them in layout order?
        // getSortedSelection gives reverse order.
        // Let's reverse back to normal order for clipboard so paste is intuitive.
        paths.reverse(); // Now normal order (top-down)
        paths.forEach(p => {
            clipboard.push(JSON.parse(JSON.stringify(getNodeByPath(p))));
        });
        console.log("Copied items to clipboard:", clipboard);
    } catch (e) { console.error("Copy failed", e); }
}

function pasteSelection() {
    if (!clipboard || clipboard.length === 0) return;
    saveState();

    // Paste after the last selected item, or at end.
    // If multiple selected, pick the last one in DOM order as insertion point.
    // Actually, just pick the last one added to set? Or finding the 'last' path.

    let targetPath = null;
    if (selectionSet.size > 0) {
        // Find "last" path in normal order
        const paths = Array.from(selectionSet).map(s => JSON.parse(s)).sort((a, b) => {
            // Normal order sort
            for (let i = 0; i < Math.min(a.length, b.length); i++) {
                if (a[i] !== b[i]) return a[i] - b[i];
            }
            return a.length - b.length;
        });
        targetPath = paths[paths.length - 1];
    }

    if (targetPath) {
        const target = getNodeByPath(targetPath);
        if (target.type === 'folder') {
            if (!target.children) target.children = [];
            clipboard.forEach(item => {
                const newItem = JSON.parse(JSON.stringify(item));
                target.children.push(newItem);
            });
        } else {
            // Insert after target
            const parentPath = targetPath.slice(0, -1);
            const idx = targetPath[targetPath.length - 1];
            clipboard.forEach((item, i) => {
                const newItem = JSON.parse(JSON.stringify(item));
                insertNodeAtPath([...parentPath, idx + 1 + i], newItem);
            });
        }
    } else {
        // Append to root
        clipboard.forEach(item => {
            const newItem = JSON.parse(JSON.stringify(item));
            poseList.push(newItem);
        });
    }
    renderPoseList();
}

// --- Rendering ---

function renderPoseList() {
    const list = document.getElementById('pose-list');
    list.innerHTML = '';
    renderRecursive(poseList, list, []);
}

function renderRecursive(items, container, pathPrefix) {
    items.forEach((item, index) => {
        const currentPath = [...pathPrefix, index];
        const pathStr = JSON.stringify(currentPath);
        const isSelected = selectionSet.has(pathStr);

        const li = document.createElement('li');
        li.className = 'pose-item';
        if (item.type === 'folder') {
            li.classList.add('folder-header');
            if (item.collapsed) li.classList.add('collapsed');
        }
        if (isSelected) {
            li.style.border = "2px solid var(--secondary-color)";
        }

        li.draggable = true;
        li.dataset.path = pathStr;

        // Drag Events
        li.addEventListener('dragstart', handleDragStart);
        li.addEventListener('dragover', handleDragOver);
        li.addEventListener('drop', handleDrop);
        li.addEventListener('dragenter', handleDragEnter);
        li.addEventListener('dragleave', handleDragLeave);
        li.onclick = (e) => {
            e.stopPropagation();
            selectItem(currentPath, e);
        };

        // Create structured layout for pose items
        // Container: Flex Row (Image | Content)

        // --- Image Column ---
        const imgCol = document.createElement('div');
        imgCol.style.display = 'flex';
        imgCol.style.alignItems = 'center';
        imgCol.style.justifyContent = 'center';
        imgCol.style.marginRight = '10px';

        // Thumbnail logic
        if (item.type === 'pose') {
            const img = document.createElement('img');
            img.className = 'pose-thumb';
            if (!item._id) item._id = Math.random().toString(36).substr(2, 9);
            img.id = `thumb-${item._id}`;

            if (item._thumbnail) {
                img.src = item._thumbnail;
            } else {
                img.src = '';
                if (!thumbnailQueue.includes(item)) {
                    thumbnailQueue.push(item);
                    if (!isProcessingThumbnails) processThumbnailQueue();
                }
            }
            // Size 80px
            img.style.width = '80px';
            img.style.height = '80px';
            img.style.borderRadius = '4px';
            img.style.backgroundColor = '#222';
            img.style.objectFit = 'contain';

            imgCol.appendChild(img);
        } else if (item.type === 'vision_check') {
            const icon = document.createElement('div');
            icon.className = 'vision-check-icon';
            icon.textContent = '👁';
            imgCol.appendChild(icon);
        } else if (item.type === 'gripper') {
            // placeholder for alignment
        }

        // --- Content Column ---
        const contentCol = document.createElement('div');
        contentCol.style.display = 'flex';
        contentCol.style.flexDirection = 'column';
        contentCol.style.flexGrow = '1';
        contentCol.style.gap = '5px';
        contentCol.style.minWidth = '0'; // Prevent flex overflow spill

        // Row 1: Top (Name + Buttons)
        const row1 = document.createElement('div');
        row1.style.display = 'flex';
        row1.style.alignItems = 'center';
        row1.style.justifyContent = 'space-between';
        row1.style.width = '100%';

        // Row 2: Bottom (Parameters)
        const row2 = document.createElement('div');
        row2.style.display = 'flex';
        row2.style.alignItems = 'center';
        row2.style.flexWrap = 'nowrap'; // try to keep on one line
        row2.style.gap = '10px';
        row2.style.fontSize = '0.9em';
        row2.style.color = '#ccc';


        // Folder Toggle (if folder)
        if (item.type === 'folder') {
            const toggle = document.createElement('span');
            toggle.className = 'folder-toggle';
            toggle.textContent = item.collapsed ? '▶' : '▼';
            toggle.onclick = (e) => {
                e.stopPropagation();
                item.collapsed = !item.collapsed;
                renderPoseList();
            };
            // Toggle goes far left, before image? Or inside row1?
            // Standard: Toggle on left of everything.
            li.appendChild(toggle);
        }

        // Add Image Col if Pose or Vision Check
        if (item.type === 'pose' || item.type === 'vision_check') li.appendChild(imgCol);

        // Name Input
        const inputName = document.createElement('input');
        inputName.type = 'text';
        inputName.className = 'pose-name';
        inputName.value = item.name;
        inputName.style.fontSize = '1.1em'; // Slightly larger title
        inputName.style.fontWeight = 'bold';

        // ... (Name Events: focus, change, drag) ...
        inputName.onfocus = function () {
            selectItem(currentPath);
            const isGeneric = this.value === 'Pose' ||
                this.value === 'New Folder' ||
                this.value.match(/^Pose \d+$/);
            if (isGeneric) this.select();
            else { const len = this.value.length; this.setSelectionRange(len, len); }
        };
        inputName.onchange = (e) => {
            saveState();
            item.name = e.target.value;
        };
        inputName.setAttribute('draggable', 'false');
        inputName.addEventListener('mousedown', (e) => e.stopPropagation());
        inputName.addEventListener('click', (e) => e.stopPropagation());
        inputName.ondragstart = (e) => { e.preventDefault(); e.stopPropagation(); };

        row1.appendChild(inputName);

        // Play/Delete Buttons (Move to Row 1 Right)
        const btnGroup = document.createElement('div');
        btnGroup.style.display = 'flex';
        btnGroup.style.gap = '5px';

        const btnPlay = document.createElement('button');
        btnPlay.className = 'btn-sm secondary';
        btnPlay.textContent = '▶';
        btnPlay.onclick = async (e) => {
            e.stopPropagation();
            if (item.type === 'gripper' || item.type === 'pose') {
                if (isExecuting) return;
                isPlaying = true;
                isExecuting = true;
                try {
                    await executeItem(item);
                } finally {
                    isPlaying = false;
                    isExecuting = false;
                }
            } else if (item.type === 'folder') {
                playRecursive([item]);
            }
        };
        btnGroup.appendChild(btnPlay);

        const btnDel = document.createElement('button');
        btnDel.className = 'btn-sm error-btn';
        btnDel.textContent = '✕';
        btnDel.onclick = (e) => {
            e.stopPropagation();
            saveState();
            removeNodeByPath(currentPath);
            selectionSet.clear();
            renderPoseList();
        };
        btnGroup.appendChild(btnDel);
        row1.appendChild(btnGroup);

        // --- Parameters (Row 2) ---

        const addLbl = (txt, parent) => {
            const s = document.createElement('span');
            s.textContent = txt;
            s.style.color = '#888';
            s.style.fontSize = '0.85em';
            s.style.whiteSpace = 'nowrap';
            parent.appendChild(s);
        };

        if (item.type === 'pose') {
            // Linear
            const lblLin = document.createElement('label');
            lblLin.style.display = 'flex';
            lblLin.style.alignItems = 'center';
            lblLin.style.marginRight = '5px';
            const chkLin = document.createElement('input');
            chkLin.type = 'checkbox';
            chkLin.checked = item.move_mode === 0x02;
            chkLin.onchange = (e) => {
                saveState();
                item.move_mode = e.target.checked ? 0x02 : 0x01;
            };
            lblLin.appendChild(chkLin);
            lblLin.appendChild(document.createTextNode('Linear'));
            row2.appendChild(lblLin);

            // Speed
            addLbl('Spd:', row2);
            const inputSpeed = document.createElement('input');
            inputSpeed.type = 'number';
            inputSpeed.className = 'pose-name';
            inputSpeed.value = item.speed;
            inputSpeed.style.width = '40px';
            inputSpeed.style.fontSize = '0.9em';
            inputSpeed.onchange = (e) => {
                saveState();
                item.speed = parseInt(e.target.value);
            };
            row2.appendChild(inputSpeed);

            // Coords
            const span = document.createElement('span');
            const pStr = item.end_pose ? `[${item.end_pose.map(v => Math.round(v)).join(',')}]` : '';
            span.textContent = pStr;
            span.className = 'pose-conf';
            span.style.fontSize = '0.75em';
            span.style.whiteSpace = 'nowrap';
            span.style.overflow = 'hidden';
            span.style.textOverflow = 'ellipsis';
            span.style.maxWidth = '150px';
            span.title = pStr; // tooltip
            row2.appendChild(span);
        }

        // Wait Time
        if (item.type !== 'folder' && item.type !== 'vision_check') {
            addLbl(item.type === 'pose' ? 'Wait:' : 'Dur:', row2);
            const inputDur = document.createElement('input');
            inputDur.type = 'number';
            inputDur.className = 'pose-name';
            inputDur.value = item.duration;
            inputDur.style.width = '50px';
            inputDur.style.fontSize = '0.9em';
            inputDur.onchange = (e) => {
                saveState();
                item.duration = parseInt(e.target.value);
            };
            row2.appendChild(inputDur);
        }

        // Assemble columns
        contentCol.appendChild(row1);
        if (item.type === 'pose') {
            contentCol.appendChild(row2);
        } else if (item.type === 'vision_check') {
            // Row 2: Prompt input
            const promptRow = document.createElement('div');
            promptRow.style.display = 'flex';
            promptRow.style.alignItems = 'center';
            promptRow.style.gap = '8px';
            promptRow.style.width = '100%';

            addLbl('Prompt:', promptRow);
            const inputPrompt = document.createElement('input');
            inputPrompt.type = 'text';
            inputPrompt.className = 'pose-name vision-prompt';
            inputPrompt.value = item.prompt || '';
            inputPrompt.placeholder = 'e.g. Is there pasta in the bowl?';
            inputPrompt.onchange = (e) => {
                saveState();
                item.prompt = e.target.value;
            };
            inputPrompt.addEventListener('mousedown', (e) => e.stopPropagation());
            inputPrompt.addEventListener('click', (e) => e.stopPropagation());
            inputPrompt.ondragstart = (e) => { e.preventDefault(); e.stopPropagation(); };
            promptRow.appendChild(inputPrompt);
            contentCol.appendChild(promptRow);

            // Row 3: Retry settings + Test Now
            const row3 = document.createElement('div');
            row3.style.display = 'flex';
            row3.style.alignItems = 'center';
            row3.style.gap = '8px';
            row3.style.fontSize = '0.9em';
            row3.style.color = '#ccc';

            addLbl('Delay:', row3);
            const inputDelay = document.createElement('input');
            inputDelay.type = 'number';
            inputDelay.className = 'pose-name';
            inputDelay.value = item.retry_delay;
            inputDelay.style.width = '55px';
            inputDelay.style.fontSize = '0.9em';
            inputDelay.title = 'Retry delay (ms)';
            inputDelay.onchange = (e) => {
                saveState();
                item.retry_delay = parseInt(e.target.value);
            };
            row3.appendChild(inputDelay);
            addLbl('ms', row3);

            addLbl('Max:', row3);
            const inputMax = document.createElement('input');
            inputMax.type = 'number';
            inputMax.className = 'pose-name';
            inputMax.value = item.max_retries;
            inputMax.style.width = '40px';
            inputMax.style.fontSize = '0.9em';
            inputMax.title = 'Max retries';
            inputMax.onchange = (e) => {
                saveState();
                item.max_retries = parseInt(e.target.value);
            };
            row3.appendChild(inputMax);

            // Test Now button
            const btnTest = document.createElement('button');
            btnTest.className = 'btn-sm secondary';
            btnTest.textContent = '🧪 Test';
            btnTest.style.marginLeft = '5px';
            const resultSpan = document.createElement('span');
            resultSpan.className = 'vision-result';
            resultSpan.style.marginLeft = '5px';
            resultSpan.style.fontSize = '0.85em';
            btnTest.onclick = async (e) => {
                e.stopPropagation();
                await testVisionCheck(item, resultSpan);
            };
            row3.appendChild(btnTest);
            row3.appendChild(resultSpan);

            contentCol.appendChild(row3);

            // Row 3.5: Reference Image Option
            const refRow = document.createElement('div');
            refRow.style.display = 'flex';
            refRow.style.alignItems = 'center';
            refRow.style.gap = '10px';
            refRow.style.padding = '5px 8px';
            refRow.style.marginTop = '5px';
            refRow.style.backgroundColor = 'rgba(255,255,255,0.05)';
            refRow.style.borderRadius = '4px';

            const chkDynamic = document.createElement('input');
            chkDynamic.type = 'checkbox';
            chkDynamic.checked = item.use_dynamic_reference || false;
            chkDynamic.onchange = (e) => { saveState(); item.use_dynamic_reference = e.target.checked; };

            const chkLbl = document.createElement('label');
            chkLbl.style.display = 'flex';
            chkLbl.style.alignItems = 'center';
            chkLbl.style.gap = '5px';
            chkLbl.style.fontSize = '0.85em';
            chkLbl.style.color = '#ccc';
            chkLbl.appendChild(chkDynamic);
            chkLbl.appendChild(document.createTextNode('Use Dynamic Ref'));
            refRow.appendChild(chkLbl);

            const addRefBtn = document.createElement('button');
            addRefBtn.className = 'btn-sm secondary';
            addRefBtn.textContent = 'Upload Static Ref';
            const refInput = document.createElement('input');
            refInput.type = 'file';
            refInput.accept = 'image/*';
            refInput.style.display = 'none';
            addRefBtn.onclick = (e) => { e.stopPropagation(); refInput.click(); };
            refInput.onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                resizeImageBase64(file, (dataUrl) => {
                    item.reference_image = dataUrl;
                    saveState();
                    renderPoseList();
                });
            };
            refRow.appendChild(addRefBtn);
            refRow.appendChild(refInput);

            if (item.reference_image) {
                const refImg = document.createElement('img');
                refImg.src = item.reference_image;
                refImg.style.height = '24px';
                refImg.style.borderRadius = '2px';
                refRow.appendChild(refImg);

                const delRefBtn = document.createElement('button');
                delRefBtn.className = 'btn-sm error-btn';
                delRefBtn.textContent = '✕';
                delRefBtn.style.padding = '0 4px';
                delRefBtn.onclick = (e) => { e.stopPropagation(); item.reference_image = null; saveState(); renderPoseList(); };
                refRow.appendChild(delRefBtn);
            }
            contentCol.appendChild(refRow);

            // Row 3.5: Engine Selection
            const engineRow = document.createElement('div');
            engineRow.style.display = 'flex';
            engineRow.style.gap = '8px';
            engineRow.style.padding = '5px 8px';
            engineRow.style.marginTop = '5px';
            engineRow.style.alignItems = 'center';

            addLbl('Engine:', engineRow);
            const engineSel = document.createElement('select');
            engineSel.className = 'val-input';
            engineSel.style.width = '180px';

            const optGemini = document.createElement('option');
            optGemini.value = 'gemini';
            optGemini.textContent = 'Gemini 2.5 API';
            const optClassic = document.createElement('option');
            optClassic.value = 'classic_cv';
            optClassic.textContent = 'Classic OpenCV (Local)';

            engineSel.appendChild(optGemini);
            engineSel.appendChild(optClassic);
            engineSel.value = item.engine || 'gemini';
            engineSel.onchange = (e) => {
                item.engine = e.target.value;
                saveState();
                renderPoseList();
            };
            engineRow.appendChild(engineSel);
            contentCol.appendChild(engineRow);

            // Row 3.75: Visual Prompts
            const visualRow = document.createElement('div');
            visualRow.style.display = 'flex';
            visualRow.style.flexWrap = 'wrap';
            visualRow.style.gap = '8px';
            visualRow.style.padding = '5px 8px';
            visualRow.style.marginTop = '5px';
            visualRow.style.backgroundColor = 'rgba(255,255,255,0.05)';
            visualRow.style.borderRadius = '4px';

            const updateVisuals = () => {
                saveState();
                if (window.VisionOverlay && window.VisionOverlay.activeItem === item) {
                    window.VisionOverlay.render();
                }
            };

            const chkBox = document.createElement('input');
            chkBox.type = 'checkbox';
            chkBox.checked = item.use_bbox || false;
            chkBox.onchange = (e) => {
                item.use_bbox = e.target.checked;
                if (item.use_bbox && !item.bbox) item.bbox = { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
                updateVisuals();
                renderPoseList();
            };
            const chkBoxLbl = document.createElement('label');
            chkBoxLbl.style.display = 'flex'; chkBoxLbl.style.gap = '4px'; chkBoxLbl.style.alignItems = 'center';
            chkBoxLbl.appendChild(chkBox); chkBoxLbl.appendChild(document.createTextNode('Region Box'));
            visualRow.appendChild(chkBoxLbl);

            const chkLine = document.createElement('input');
            chkLine.type = 'checkbox';
            chkLine.checked = item.use_threshold || false;
            chkLine.onchange = (e) => {
                item.use_threshold = e.target.checked;
                if (item.use_threshold && !item.threshold) item.threshold = { x1: 0, y1: 0.5, x2: 1, y2: 0.5 };
                updateVisuals();
                renderPoseList();
            };
            const chkLineLbl = document.createElement('label');
            chkLineLbl.style.display = 'flex'; chkLineLbl.style.gap = '4px'; chkLineLbl.style.alignItems = 'center'; chkLineLbl.style.marginLeft = '10px';
            chkLineLbl.appendChild(chkLine); chkLineLbl.appendChild(document.createTextNode('Target Line'));
            visualRow.appendChild(chkLineLbl);

            contentCol.appendChild(visualRow);

            // Row 4: Examples (Few-Shot)
            const row4 = document.createElement('div');
            row4.style.display = 'flex';
            row4.style.flexDirection = 'column';
            row4.style.gap = '5px';
            row4.style.marginTop = '5px';
            row4.style.padding = '8px';
            row4.style.backgroundColor = 'rgba(0,0,0,0.2)';
            row4.style.borderRadius = '4px';

            const exampleHeader = document.createElement('div');
            exampleHeader.style.display = 'flex';
            exampleHeader.style.justifyContent = 'space-between';
            exampleHeader.style.alignItems = 'center';
            exampleHeader.style.fontSize = '0.85em';
            exampleHeader.style.color = '#ccc';
            exampleHeader.textContent = 'Few-Shot Examples (Optional):';

            const btnGroup = document.createElement('div');
            btnGroup.style.display = 'flex';
            btnGroup.style.gap = '5px';

            const addTrueBtn = document.createElement('button');
            addTrueBtn.className = 'btn-sm';
            addTrueBtn.style.padding = '2px 8px';
            addTrueBtn.style.backgroundColor = '#2d5a2d';
            addTrueBtn.style.color = 'white';
            addTrueBtn.textContent = '+ True';
            const trueInput = document.createElement('input');
            trueInput.type = 'file';
            trueInput.accept = 'image/*';
            trueInput.style.display = 'none';
            addTrueBtn.onclick = (e) => { e.stopPropagation(); trueInput.click(); };
            trueInput.onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                resizeImageBase64(file, (dataUrl) => {
                    if (!item.true_examples) item.true_examples = [];
                    item.true_examples.push(dataUrl);
                    saveState();
                    renderPoseList();
                });
            };
            btnGroup.appendChild(addTrueBtn);
            btnGroup.appendChild(trueInput);

            const addFalseBtn = document.createElement('button');
            addFalseBtn.className = 'btn-sm';
            addFalseBtn.style.padding = '2px 8px';
            addFalseBtn.style.backgroundColor = '#5a2d2d';
            addFalseBtn.style.color = 'white';
            addFalseBtn.textContent = '+ False';
            const falseInput = document.createElement('input');
            falseInput.type = 'file';
            falseInput.accept = 'image/*';
            falseInput.style.display = 'none';
            addFalseBtn.onclick = (e) => { e.stopPropagation(); falseInput.click(); };
            falseInput.onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                resizeImageBase64(file, (dataUrl) => {
                    if (!item.false_examples) item.false_examples = [];
                    item.false_examples.push(dataUrl);
                    saveState();
                    renderPoseList();
                });
            };
            btnGroup.appendChild(addFalseBtn);
            btnGroup.appendChild(falseInput);

            exampleHeader.appendChild(btnGroup);
            row4.appendChild(exampleHeader);

            const thumbsContainer = document.createElement('div');
            thumbsContainer.style.display = 'flex';
            thumbsContainer.style.flexWrap = 'wrap';
            thumbsContainer.style.gap = '5px';

            const renderThumb = (b64, type, arr, idx) => {
                const wrap = document.createElement('div');
                wrap.style.position = 'relative';

                const img = document.createElement('img');
                img.src = b64;
                img.style.width = '40px';
                img.style.height = '40px';
                img.style.objectFit = 'cover';
                img.style.borderRadius = '3px';
                img.style.border = type === 'true' ? '2px solid #5cb85c' : '2px solid #d9534f';

                const del = document.createElement('div');
                del.textContent = '×';
                del.style.position = 'absolute';
                del.style.top = '-5px';
                del.style.right = '-5px';
                del.style.background = 'black';
                del.style.color = 'white';
                del.style.borderRadius = '50%';
                del.style.width = '14px';
                del.style.height = '14px';
                del.style.fontSize = '10px';
                del.style.display = 'flex';
                del.style.alignItems = 'center';
                del.style.justifyContent = 'center';
                del.style.cursor = 'pointer';
                del.onclick = (e) => {
                    e.stopPropagation();
                    arr.splice(idx, 1);
                    saveState();
                    renderPoseList();
                };

                wrap.appendChild(img);
                wrap.appendChild(del);
                thumbsContainer.appendChild(wrap);
            };

            if (item.true_examples) {
                item.true_examples.forEach((ex, i) => renderThumb(ex, 'true', item.true_examples, i));
            }
            if (item.false_examples) {
                item.false_examples.forEach((ex, i) => renderThumb(ex, 'false', item.false_examples, i));
            }

            if ((item.true_examples && item.true_examples.length > 0) || (item.false_examples && item.false_examples.length > 0)) {
                row4.appendChild(thumbsContainer);
            }

            contentCol.appendChild(row4);
        } else if (item.type === 'gripper') {
            // Only for Close (<= 50) show controls
            if (item.value <= 50) {
                addLbl('Pos:', row2);
                const inputPos = document.createElement('input');
                inputPos.type = 'number';
                inputPos.className = 'pose-name';
                inputPos.value = item.value;
                inputPos.style.width = '40px';
                inputPos.style.fontSize = '0.9em';
                inputPos.onchange = (e) => {
                    saveState();
                    item.value = parseInt(e.target.value);
                };
                row2.appendChild(inputPos);

                addLbl('Force:', row2);
                const inputForce = document.createElement('input');
                inputForce.type = 'number';
                inputForce.className = 'pose-name';
                inputForce.value = item.effort || 1000;
                inputForce.style.width = '50px';
                inputForce.style.fontSize = '0.9em';
                inputForce.step = '100';
                inputForce.onchange = (e) => {
                    saveState();
                    item.effort = parseInt(e.target.value);
                };
                row2.appendChild(inputForce);

                contentCol.appendChild(row2);
            }
        }

        li.appendChild(contentCol);

        container.appendChild(li);

        // Children (for folders)
        if (item.type === 'folder' && !item.collapsed) {
            const ul = document.createElement('ul');
            ul.className = 'folder-children';
            renderRecursive(item.children || [], ul, currentPath);
            container.appendChild(ul);
        }
    });
}

// --- Recursive Execution ---
let currentIndex = 0;
let isPaused = false;
let isExecuting = false;

// --- Wait Functions ---

function waitForJointTarget(targetJoints, tolerance = 1.0, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        console.log("Sequencer: Waiting for joints...", targetJoints);
        const check = () => {
            if (!isPlaying) {
                console.log("Sequencer: Stopped waiting for joints (isPlaying=false)");
                resolve();
                return;
            }
            if (Date.now() - start > timeout) {
                console.warn("Sequencer: Wait for joints timed out");
                resolve(); // Proceed anyway
                return;
            }
            if (latestJoints) {
                let diff = 0;
                for (let i = 0; i < 6; i++) {
                    diff += Math.pow(latestJoints[i] - targetJoints[i], 2);
                }
                const rms = Math.sqrt(diff / 6);
                if (rms < tolerance) {
                    console.log(`Sequencer: Joint target reached (RMS: ${rms.toFixed(3)})`);
                    resolve();
                    return;
                }
            } else {
                console.warn("Sequencer: latestJoints is missing");
            }
            setTimeout(check, 100);
        };
        check();
    });
}

function waitForGripperTarget(targetVal, tolerance = 5.0, timeout = 5000) {
    return new Promise((resolve) => {
        const start = Date.now();
        console.log(`Sequencer: Waiting for gripper: ${targetVal} (Current: ${latestGripper})`);
        const check = () => {
            if (!isPlaying) {
                console.log("Sequencer: Stopped waiting for gripper (isPlaying=false)");
                resolve();
                return;
            }
            if (Date.now() - start > timeout) {
                console.warn("Sequencer: Wait for gripper timed out");
                resolve();
                return;
            }
            const diff = Math.abs(latestGripper - targetVal);
            if (diff < tolerance) {
                console.log(`Sequencer: Gripper target reached (Diff: ${diff.toFixed(1)})`);
                resolve();
                return;
            }
            setTimeout(check, 100);
        };
        check();
    });
}

async function executeItem(item) {
    console.log("Sequencer: executeItem called for", item.type, item.name);
    if (item.type === 'gripper') {
        console.log(`Sequencer: Executing gripper action: ${item.value}`);
        await moveGripper(item.value, item.effort || 1000);
        await waitForGripperTarget(item.value);
    } else if (item.type === 'pose') {
        console.log(`Sequencer: Executing pose action: ${item.name || 'Unnamed Pose'}`);
        await moveToPose(item);
        if (item.joints && item.joints.length === 6) {
            await waitForJointTarget(item.joints);
        } else {
            console.warn("Sequencer: Pose item missing joints data", item);
        }
    } else if (item.type === 'vision_check') {
        await executeVisionCheck(item);
    } else if (item.type === 'capture_reference') {
        console.log(`Sequencer: Executing capture reference`);
        try {
            const res = await fetch('/api/capture_reference', { method: 'POST' });
            const data = await res.json();
            if (!data.success) console.error("Capture reference failed:", data.message);
        } catch (e) {
            console.error("Capture reference network error:", e);
        }
        await new Promise(r => setTimeout(r, item.duration || 500));
    }
}

async function executeVisionCheck(item) {
    const statusEl = document.getElementById('status');
    const maxRetries = item.max_retries || 10;
    const retryDelay = item.retry_delay || 2000;
    const startTime = Date.now();

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (!isPlaying) {
            console.log("Sequencer: Vision check aborted (isPlaying=false)");
            return;
        }

        const elapsed = Math.floor((Date.now() - startTime) / 1000);
        statusEl.textContent = `👁 Vision: "${item.prompt}" — attempt ${attempt}/${maxRetries} — ${elapsed}s elapsed`;
        statusEl.className = '';

        try {
            const payload = {
                engine: item.engine || 'gemini',
                prompt: item.prompt,
                true_examples: item.true_examples || [],
                false_examples: item.false_examples || [],
                reference_image: item.reference_image || null,
                use_dynamic_reference: item.use_dynamic_reference || false,
                bbox: item.use_bbox ? item.bbox : null,
                threshold: item.use_threshold ? item.threshold : null
            };
            const res = await fetch('/api/vision_check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json();

            if (data.success && data.result === true) {
                const totalTime = Math.floor((Date.now() - startTime) / 1000);
                statusEl.textContent = `✅ Vision check passed: "${item.prompt}" (attempt ${attempt}, ${totalTime}s)`;
                statusEl.className = 'success';
                console.log(`Sequencer: Vision check PASSED on attempt ${attempt}`);
                return;
            }

            console.log(`Sequencer: Vision check attempt ${attempt} returned false (raw: ${data.raw_response})`);
        } catch (e) {
            console.error(`Sequencer: Vision check attempt ${attempt} error:`, e);
        }

        // Wait before retry (unless last attempt)
        if (attempt < maxRetries) {
            const waitStart = Date.now();
            while (Date.now() - waitStart < retryDelay) {
                if (!isPlaying) return;
                await new Promise(r => setTimeout(r, 50));
            }
        }
    }

    // Exhausted retries
    const totalTime = Math.floor((Date.now() - startTime) / 1000);
    statusEl.textContent = `⚠ Vision check timed out after ${maxRetries} attempts (${totalTime}s): "${item.prompt}"`;
    statusEl.className = 'error';
    console.warn(`Sequencer: Vision check FAILED after ${maxRetries} attempts`);
}

async function playSequence(restart = false) {
    console.log("Sequencer: playSequence called, restart:", restart);
    if (isExecuting && !restart) {
        console.warn("Sequencer: Already executing, ignoring play call");
        return;
    }

    // Update Button State helper
    const updateButtons = () => {
        const btnPlay = document.getElementById('btn-play');
        const btnPause = document.getElementById('btn-pause');
        if (!btnPlay || !btnPause) return;

        if (isPlaying) {
            btnPlay.textContent = '↻ Restart';
            btnPause.textContent = isPaused ? '▶ Resume' : '⏸ Pause';
            btnPause.className = isPaused ? 'primary' : 'error-btn';
        } else {
            btnPlay.textContent = '▶ Play';
            btnPause.textContent = '⏸ Pause';
            btnPause.className = 'error-btn';
        }
    };

    if (restart) {
        currentIndex = 0;
        isPaused = false;
    }

    isPlaying = true;
    updateButtons();

    const statusEl = document.getElementById('status');
    statusEl.textContent = restart ? 'Starting sequence...' : 'Resuming sequence...';

    // Deep flatten for execution
    const flatList = flattenSequence(poseList);

    isExecuting = true;
    try {
        // Loop from currentIndex
        for (let i = currentIndex; i < flatList.length; i++) {
            if (!isPlaying) {
                break; // Stopped (E-Stop)
            }

            // Check Pause
            if (isPaused) {
                statusEl.textContent = 'Paused.';
                updateButtons();
                return; // Exit loop, preserve currentIndex
            }

            currentIndex = i; // Track progress
            const item = flatList[i];

            statusEl.textContent = `Running: ${item.name || 'Step ' + (i + 1)}`;

            await executeItem(item);

            // Additional Wait (optional delay after move completion)
            if (item.duration > 0) {
                const startWait = Date.now();
                while (Date.now() - startWait < item.duration) {
                    if (!isPlaying) break; // Only break on Stop, not Pause
                    await new Promise(r => setTimeout(r, 50));
                }
            }

            // Allow start of next item
            currentIndex = i + 1;
        }

        if (currentIndex >= flatList.length && isPlaying && !isPaused) {
            statusEl.textContent = 'Sequence finished.';
            isPlaying = false;
            currentIndex = 0;
            updateButtons();
        }
    } finally {
        isExecuting = false;
    }
}

async function togglePause() {
    const statusEl = document.getElementById('status');

    if (isPlaying && !isPaused) {
        // PAUSE (Soft)
        isPaused = true;
        statusEl.textContent = 'Pausing after current move...';

        const btnPlay = document.getElementById('btn-play');
        const btnPause = document.getElementById('btn-pause');
        if (btnPlay) btnPlay.textContent = '↻ Restart';
        if (btnPause) {
            btnPause.textContent = '▶ Resume';
            btnPause.className = 'primary';
        }
    } else if (isPaused) {
        // RESUME
        isPaused = false;
        statusEl.textContent = 'Resuming...';

        // Update buttons back to Pause state
        const btnPause = document.getElementById('btn-pause');
        if (btnPause) {
            btnPause.textContent = '⏸ Pause';
            btnPause.className = 'error-btn';
        }

        playSequence(false); // Resume (no restart)
    }
}

async function emergencyStop() {
    // HARD STOP
    isPlaying = false;
    isPaused = false;
    currentIndex = 0; // Reset

    const statusEl = document.getElementById('status');
    statusEl.textContent = 'EMERGENCY STOP TRIGGERED!';
    statusEl.className = 'error';

    // Update buttons reset
    const btnPlay = document.getElementById('btn-play');
    const btnPause = document.getElementById('btn-pause');
    if (btnPlay) btnPlay.textContent = '▶ Play';
    if (btnPause) {
        btnPause.textContent = '⏸ Pause';
        btnPause.className = 'error-btn';
    }

    try {
        await fetch('/api/stop', { method: 'POST' });
    } catch (e) {
        console.error("E-Stop failed to send:", e);
    }
}

async function playRecursive(list) {
    if (isExecuting) return;
    isPlaying = true;
    isExecuting = true;
    try {
        const flatList = flattenSequence(list);
        for (const item of flatList) {
            if (!isPlaying) break;
            await executeItem(item);
            if (item.duration > 0) {
                const startWait = Date.now();
                while (Date.now() - startWait < item.duration) {
                    if (!isPlaying) break;
                    await new Promise(r => setTimeout(r, 50));
                }
            }
        }
    } finally {
        isPlaying = false;
        isExecuting = false;
        document.getElementById('status').textContent = 'Ready';
    }
}

// Ensure flatten function exists or logic is right
function flattenSequence(list) {
    let result = [];
    list.forEach(item => {
        if (item.type === 'folder') {
            if (item.children) result = result.concat(flattenSequence(item.children));
        } else {
            result.push(item);
        }
    });
    return result;
}

function stopSequence() {
    isPlaying = false;
    document.getElementById('status').textContent = 'Sequence stopped';
}

function saveSequence() {
    if (poseList.length === 0) {
        alert("Sequence is empty!");
        return;
    }
    const blob = new Blob([JSON.stringify(poseList, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'piper_sequence.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function loadSequence(input) {
    const file = input.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (e) {
        try {
            const data = JSON.parse(e.target.result);
            if (Array.isArray(data)) {
                poseList = data;
                // Validate/Fix structure if legacy
                poseList.forEach(item => {
                    if (!item.type) {
                        item.type = item.joints ? 'pose' : 'gripper'; // Simple heuristic
                    }
                });
                renderPoseList();
                document.getElementById('status').textContent = 'Sequence loaded successfully';
                document.getElementById('status').className = 'success';
            } else {
                throw new Error("Invalid file format: Not an array");
            }
        } catch (err) {
            alert("Failed to load sequence: " + err.message);
        }
    };
    reader.readAsText(file);
    input.value = '';
}


// --- Drag & Drop (Updated for Tree) ---

function handleDragStart(e) {
    e.stopPropagation();
    dragSrcPath = JSON.parse(this.dataset.path);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', JSON.stringify(dragSrcPath));
    this.classList.add('dragging');
}

function handleDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';

    // Visual feedback
    const rect = this.getBoundingClientRect();
    const relY = e.clientY - rect.top;

    this.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-folder');

    // If dragging over a folder, allow "insert inside" zone in middle
    // If generic item, only top/bottom

    // Check if target is folder
    // We need to look up item to know type? Or check class?
    const isFolder = this.classList.contains('folder-header');

    if (isFolder) {
        if (relY < rect.height * 0.25) this.classList.add('drag-over-top');
        else if (relY > rect.height * 0.75) this.classList.add('drag-over-bottom');
        else this.classList.add('drag-over-folder');
    } else {
        if (relY < rect.height * 0.5) this.classList.add('drag-over-top');
        else this.classList.add('drag-over-bottom');
    }

    return false;
}

function handleDragEnter(e) {
    e.preventDefault();
    e.stopPropagation();
}

function handleDragLeave(e) {
    e.preventDefault();
    e.stopPropagation();
    this.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-folder');
}

function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    this.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-folder');

    const destPath = JSON.parse(this.dataset.path);
    if (!dragSrcPath || JSON.stringify(dragSrcPath) === JSON.stringify(destPath)) return;

    // Calculate position relative to target
    const rect = this.getBoundingClientRect();
    const relY = e.clientY - rect.top;

    let position = 'after';
    const isFolder = this.classList.contains('folder-header');

    if (isFolder && relY >= rect.height * 0.25 && relY <= rect.height * 0.75) {
        position = 'inside';
    } else if (relY < rect.height * 0.5) {
        position = 'before';
    }

    // Perform Move
    saveState();
    // 1. Remove Source
    const srcItem = removeNodeByPath(dragSrcPath);

    // 2. Adjust Dest Path if needed (if src was removed from same list before dest)
    // Actually, paths might be invalidated if we mutate tree.
    // Re-fetching dest path is tricky if it shifted.
    // However, removeNodeByPath mutates 'poseList'.
    // If src and dest share a parent, and src index < dest index, dest index decrements.

    // Let's implement robust re-calculation? 
    // Or cheat: re-read lists?
    // Since paths are arrays of indices, this is sensitive.

    // Simplification: Refresh references isn't easy.
    // Let's rely on the fact we have the arrays.

    // CORRECT APPROACH:
    // If src is "higher up" in the same list as dest, dest index--.
    // Check prefix equality.

    // But wait, we already removed it.
    // If we removed it, we need to know where to put it.
    // BUT 'destPath' was generated BEFORE removal.

    // Fix:
    let adjustedDestPath = [...destPath];

    // Check if same parent list
    const srcParent = dragSrcPath.slice(0, -1);
    const destParent = destPath.slice(0, -1);

    if (JSON.stringify(srcParent) === JSON.stringify(destParent)) {
        const srcIdx = dragSrcPath[dragSrcPath.length - 1];
        const destIdx = destPath[destPath.length - 1];

        if (srcIdx < destIdx) {
            adjustedDestPath[adjustedDestPath.length - 1]--;
        }
    }

    if (position === 'inside') {
        const folder = getNodeByPath(adjustedDestPath);
        if (!folder.children) folder.children = [];
        folder.children.push(srcItem);
        folder.collapsed = false; // Auto expand
    } else {
        const parentPath = adjustedDestPath.slice(0, -1);
        const idx = adjustedDestPath[adjustedDestPath.length - 1];
        const insertIdx = position === 'before' ? idx : idx + 1;
        insertNodeAtPath([...parentPath, insertIdx], srcItem);
    }

    renderPoseList();
    dragSrcPath = null;
    return false;
}


// --- Initialization ---
window.onload = function () {
    console.log("Window loaded. Checking for Piper3D...");
    if (window.Piper3D) {
        console.log("Piper3D found. Initializing...");
        window.Piper3D.init();
    } else {
        console.error("Piper3D not found!");
    }
    pollState();
    getCurrentPose();

    const slider = document.getElementById('gripper');
    if (slider) {
        slider.addEventListener('input', function (e) {
            document.getElementById('gripper-val').textContent = e.target.value;
        });
    }

    // Keyboard Shortcuts
    document.addEventListener('keydown', function (e) {
        // Robust check for input focus
        const tag = e.target.tagName.toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable) {
            return;
        }

        if (e.ctrlKey || e.metaKey) {
            switch (e.key.toLowerCase()) {
                case 'x':
                    e.preventDefault();
                    cutSelection();
                    break;
                case 'c':
                    e.preventDefault();
                    copySelection();
                    break;
                case 'v':
                    e.preventDefault();
                    pasteSelection();
                    break;
                case 'z':
                    e.preventDefault();
                    if (e.shiftKey) redo();
                    else undo();
                    break;
                case 'y':
                    e.preventDefault();
                    redo();
                    break;
            }
        }
        // Delete key to remove selection
        if (e.key === 'Delete' || e.key === 'Backspace') {
            if (selectionSet.size > 0) {
                e.preventDefault();
                saveState();
                const paths = getSortedSelection();
                paths.forEach(p => removeNodeByPath(p));
                selectionSet.clear();
                renderPoseList();
            }
        }
    });
};
