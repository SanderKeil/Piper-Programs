import { useState, useRef, useEffect } from 'react'
import JSZip from 'jszip';
import { saveAs } from 'file-saver';
import './index.css'

function App() {
  const [apiKey, setApiKey] = useState(localStorage.getItem('gemini_api_key') || '');
  const [videoFile, setVideoFile] = useState(null);
  const [videoUrl, setVideoUrl] = useState('');

  const [prompt, setPrompt] = useState('Based on the examples above, evaluate the live image. Give a 1-sentence reasoning of what you observe, then conclude strictly with either "FINAL: TRUE" or "FINAL: FALSE".');
  const [trueExamples, setTrueExamples] = useState([]);
  const [falseExamples, setFalseExamples] = useState([]);
  const [referenceFrame, setReferenceFrame] = useState(null);

  const [engine, setEngine] = useState('gemini');
  const [useBbox, setUseBbox] = useState(false);
  const [bbox, setBbox] = useState({ x: 0.2, y: 0.2, w: 0.6, h: 0.6 });
  const [useThreshold, setUseThreshold] = useState(false);
  const [threshold, setThreshold] = useState({ x1: bbox.x, y1: 0.5, x2: bbox.x + bbox.w, y2: 0.5 });

  const [testResult, setTestResult] = useState(null);
  const [isTesting, setIsTesting] = useState(false);
  const [testFrame, setTestFrame] = useState(null);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const svgRef = useRef(null);
  const draggingRef = useRef(null);
  const bboxRef = useRef(bbox);
  const thresholdRef = useRef(threshold);
  const [renderRect, setRenderRect] = useState(null);

  useEffect(() => { bboxRef.current = bbox; }, [bbox]);
  useEffect(() => { thresholdRef.current = threshold; }, [threshold]);

  const updateRenderRect = () => {
    if (!videoRef.current) return;
    const v = videoRef.current;
    if (!v.videoWidth) return;
    const w = v.videoWidth;
    const h = v.videoHeight;
    const W = v.clientWidth;
    const H = v.clientHeight;
    if (!W || !H) return;

    const scale = Math.min(W / w, H / h);
    setRenderRect({
      x: (W - w * scale) / 2,
      y: (H - h * scale) / 2,
      w: w * scale,
      h: h * scale
    });
  };

  useEffect(() => {
    window.addEventListener('resize', updateRenderRect);
    return () => window.removeEventListener('resize', updateRenderRect);
  }, []);

  useEffect(() => {
    const timeout = setTimeout(updateRenderRect, 50);
    return () => clearTimeout(timeout);
  }, [useBbox, useThreshold]);

  useEffect(() => {
    const handleGlobalMouseMove = (e) => {
      if (!draggingRef.current || !svgRef.current) return;
      const drag = draggingRef.current;
      const rect = svgRef.current.getBoundingClientRect();

      let px = (e.clientX - rect.left) / rect.width;
      let py = (e.clientY - rect.top) / rect.height;
      px = Math.max(0, Math.min(1, px));
      py = Math.max(0, Math.min(1, py));

      if (drag.type === 'bbox') {
        const box = { ...bboxRef.current };
        if (drag.point === 'tl') {
          const br_x = box.x + box.w;
          const br_y = box.y + box.h;
          box.x = Math.min(px, br_x - 0.05);
          box.y = Math.min(py, br_y - 0.05);
          box.w = br_x - box.x;
          box.h = br_y - box.y;
        } else if (drag.point === 'br') {
          box.w = Math.max(px - box.x, 0.05);
          box.h = Math.max(py - box.y, 0.05);
        }
        setBbox(box);
      } else if (drag.type === 'threshold') {
        const ln = { ...thresholdRef.current };
        if (drag.point === 'p1') {
          ln.x1 = px; ln.y1 = py;
        } else if (drag.point === 'p2') {
          ln.x2 = px; ln.y2 = py;
        }
        setThreshold(ln);
      }
    };

    const handleGlobalMouseUp = () => {
      if (draggingRef.current) {
        draggingRef.current = null;
      }
    };

    document.addEventListener('mousemove', handleGlobalMouseMove);
    document.addEventListener('mouseup', handleGlobalMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleGlobalMouseMove);
      document.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem('gemini_api_key', apiKey);
  }, [apiKey]);

  const handleVideoUpload = (e) => {
    const file = e.target.files[0];
    if (file) {
      setVideoFile(file);
      setVideoUrl(URL.createObjectURL(file));
      setTrueExamples([]);
      setFalseExamples([]);
      setTestResult(null);
    }
  };

  const captureFrame = () => {
    if (!videoRef.current) return null;
    const canvas = canvasRef.current;
    canvas.width = videoRef.current.videoWidth;
    canvas.height = videoRef.current.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);

    if (useBbox) {
      ctx.strokeStyle = "red";
      ctx.lineWidth = 4;
      ctx.strokeRect(bbox.x * canvas.width, bbox.y * canvas.height, bbox.w * canvas.width, bbox.h * canvas.height);
    }

    if (useThreshold) {
      ctx.strokeStyle = "#00ff00"; // lime/neon green
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(threshold.x1 * canvas.width, threshold.y1 * canvas.height);
      ctx.lineTo(threshold.x2 * canvas.width, threshold.y2 * canvas.height);
      ctx.stroke();
    }

    // Downscale for optimization (preserves 1080p limit)
    const targetW = 1920;
    const scale = Math.min(1, targetW / canvas.width);

    const scaledCanvas = document.createElement('canvas');
    scaledCanvas.width = canvas.width * scale;
    scaledCanvas.height = canvas.height * scale;
    const sCtx = scaledCanvas.getContext('2d');
    sCtx.imageSmoothingEnabled = true;
    sCtx.imageSmoothingQuality = 'high';
    sCtx.drawImage(canvas, 0, 0, scaledCanvas.width, scaledCanvas.height);

    // returns "data:image/jpeg;base64,......."
    return scaledCanvas.toDataURL('image/jpeg', 0.95);
  };

  const addTrueExample = () => {
    const frame = captureFrame();
    if (frame) setTrueExamples([...trueExamples, frame]);
  };

  const addFalseExample = () => {
    const frame = captureFrame();
    if (frame) setFalseExamples([...falseExamples, frame]);
  };

  const addReferenceFrame = () => {
    const frame = captureFrame();
    if (frame) setReferenceFrame(frame);
  };

  const removeExample = (type, index) => {
    if (type === 'true') {
      setTrueExamples(trueExamples.filter((_, i) => i !== index));
    } else {
      setFalseExamples(falseExamples.filter((_, i) => i !== index));
    }
  };

  const exportExamplesZip = async () => {
    const zip = new JSZip();
    trueExamples.forEach((ex, i) => {
      zip.file(`true_example_${i + 1}.jpg`, ex.split(',')[1], { base64: true });
    });
    falseExamples.forEach((ex, i) => {
      zip.file(`false_example_${i + 1}.jpg`, ex.split(',')[1], { base64: true });
    });
    if (referenceFrame) {
      zip.file(`reference_example.jpg`, referenceFrame.split(',')[1], { base64: true });
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    saveAs(blob, 'vision_examples.zip');
  };

  const runTest = async () => {
    if (engine === 'gemini' && !apiKey) {
      alert("Please enter your Gemini API Key first.");
      return;
    }

    const frame = captureFrame();
    if (!frame) return;

    setTestFrame(frame);
    setIsTesting(true);
    setTestResult(null);

    try {
      if (engine === 'classic_cv') {
        const payload = {
          engine: 'classic_cv',
          test_image: frame,
          prompt: prompt,
          reference_image: referenceFrame || null,
          use_dynamic_reference: false,
          bbox: useBbox ? bbox : null,
          threshold: useThreshold ? threshold : null
        };
        const res = await fetch('/api/vision_check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();

        if (data.success) {
          setTestResult({
            text: `Classic CV Mode: ${data.raw_response}`,
            conclusion: data.result ? 'TRUE' : 'FALSE',
            success: true
          });
          if (data.image) {
            setTestFrame(data.image);
          }
        } else {
          throw new Error(data.message || "Unknown error from Classic CV");
        }
        return;
      }

      const contents = [];

      const decodeB64 = (dataUrl) => dataUrl.split(',')[1];

      // Few-Shot Prompting
      trueExamples.forEach((ex) => {
        contents.push({ text: "Here is an example of what is TRUE:" });
        contents.push({ inlineData: { mimeType: "image/jpeg", data: decodeB64(ex) } });
      });

      falseExamples.forEach((ex) => {
        contents.push({ text: "Here is an example of what is FALSE:" });
        contents.push({ inlineData: { mimeType: "image/jpeg", data: decodeB64(ex) } });
      });

      if (referenceFrame) {
        contents.push({ text: "Here is Image A (Reference frame):" });
        contents.push({ inlineData: { mimeType: "image/jpeg", data: decodeB64(referenceFrame) } });
        contents.push({ text: "Here is Image B (Current Live frame):" });
        contents.push({ inlineData: { mimeType: "image/jpeg", data: decodeB64(frame) } });
      } else {
        contents.push({ inlineData: { mimeType: "image/jpeg", data: decodeB64(frame) } });
      }

      const hasContext = trueExamples.length > 0 || falseExamples.length > 0 || referenceFrame;
      if (hasContext) {
        contents.push({ text: `Instruction: ${prompt}\nBased on the examples above, evaluate the live image. Give a 1-sentence reasoning of what you observe, then conclude strictly with either 'FINAL: TRUE' or 'FINAL: FALSE'.` });
      } else {
        contents.push({ text: `Instruction: ${prompt}\nGive a 1-sentence reasoning of what you observe, then conclude strictly with either 'FINAL: TRUE' or 'FINAL: FALSE'.` });
      }

      const payload = {
        contents: [{ parts: contents }],
        generationConfig: {
          maxOutputTokens: 1500,
        }
      };

      let data = null;
      let maxRetries = 5;

      for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          data = await res.json();

          if (data.error) {
            const isTrafficError = data.error.code === 503 || data.error.code === 429;
            if (isTrafficError && attempt < maxRetries - 1) {
              const backoff = (2 ** attempt) * 2000;
              console.warn(`[API] High Demand on attempt ${attempt + 1}. Retrying in ${backoff}ms...`);
              await new Promise(r => setTimeout(r, backoff));
              continue;
            }
            throw new Error(data.error.message || "Unknown API Error");
          }
          break;
        } catch (err) {
          if (attempt >= maxRetries - 1) throw err;
          const backoff = (2 ** attempt) * 2000;
          console.warn(`[API] Fetch Error on attempt ${attempt + 1}. Retrying in ${backoff}ms...`);
          await new Promise(r => setTimeout(r, backoff));
        }
      }

      const candidate = data.candidates?.[0];
      let text = candidate?.content?.parts?.[0]?.text;

      if (!text) {
        if (candidate?.finishReason) {
          text = `[Blocked] Generation stopped due to: ${candidate.finishReason}`;
          if (candidate.finishReason === 'SAFETY') {
            text += " (Google's safety filters triggered on the image out of caution)";
          }
        } else if (data.promptFeedback?.blockReason) {
          text = `[Blocked] Prompt blocked: ${data.promptFeedback.blockReason}`;
        } else {
          text = "No response text found.";
        }
      }
      const rawLower = text.toLowerCase();
      const isTrue = rawLower.includes('final: true');
      const isFalse = rawLower.includes('final: false');

      let conclusion = "UNKNOWN";
      if (isTrue && !isFalse) conclusion = "TRUE";
      if (isFalse && !isTrue) conclusion = "FALSE";
      if (isTrue && isFalse) conclusion = "AMBIGUOUS (Both True/False strings found)";

      setTestResult({
        text,
        conclusion,
        success: conclusion !== "UNKNOWN" && conclusion !== "AMBIGUOUS"
      });

    } catch (e) {
      setTestResult({ text: `Error: ${e.message}`, conclusion: 'ERROR', success: false });
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <div className="app-container">
      <header className="header">
        <h1>👁 Vision Verifier Tester</h1>
        <div className="api-key-container" style={{ display: 'flex', gap: '15px', alignItems: 'center' }}>
          <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            Engine:
            <select value={engine} onChange={e => setEngine(e.target.value)} style={{ padding: '5px' }}>
              <option value="gemini">Gemini 2.5 API</option>
              <option value="classic_cv">Classic OpenCV (Local)</option>
            </select>
          </label>
          <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <label>API Key:</label>
            <input
              type="password"
              placeholder="AIzaSy..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              disabled={engine === 'classic_cv'}
            />
          </div>
        </div>
      </header>

      <main className="main-content">
        <section className="video-section card">
          <h2>1. Load & Play Video</h2>
          <input type="file" accept="video/*" onChange={handleVideoUpload} className="file-input" />

          {videoUrl && (
            <div className="video-player-wrapper" style={{ position: 'relative' }}>
              <video
                ref={videoRef}
                src={videoUrl}
                controls
                className="video-player"
                style={{ display: 'block', width: '100%' }}
                onLoadedMetadata={updateRenderRect}
                onPlay={updateRenderRect}
              />
              <svg
                ref={svgRef}
                style={{
                  position: 'absolute',
                  top: renderRect ? renderRect.y : 0,
                  left: renderRect ? renderRect.x : 0,
                  width: renderRect ? renderRect.w : '100%',
                  height: renderRect ? renderRect.h : '100%',
                  pointerEvents: 'none'
                }}
              >
                {useBbox && (() => {
                  const x = bbox.x * 100 + '%';
                  const y = bbox.y * 100 + '%';
                  const w = bbox.w * 100 + '%';
                  const h = bbox.h * 100 + '%';
                  return (
                    <>
                      <rect x={x} y={y} width={w} height={h} stroke="red" strokeWidth="4" fill="none" />
                      <circle cx={x} cy={y} r="12" fill="red" opacity="0.8" style={{ pointerEvents: 'auto', cursor: 'nwse-resize' }}
                        onMouseDown={(e) => { e.preventDefault(); draggingRef.current = { type: 'bbox', point: 'tl' }; }} />
                      <circle cx={(bbox.x + bbox.w) * 100 + '%'} cy={(bbox.y + bbox.h) * 100 + '%'} r="12" fill="red" opacity="0.8" style={{ pointerEvents: 'auto', cursor: 'nwse-resize' }}
                        onMouseDown={(e) => { e.preventDefault(); draggingRef.current = { type: 'bbox', point: 'br' }; }} />
                    </>
                  );
                })()}

                {useThreshold && (() => {
                  const x1 = threshold.x1 * 100 + '%';
                  const y1 = threshold.y1 * 100 + '%';
                  const x2 = threshold.x2 * 100 + '%';
                  const y2 = threshold.y2 * 100 + '%';
                  return (
                    <>
                      <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#00ff00" strokeWidth="4" />
                      <circle cx={x1} cy={y1} r="12" fill="#00ff00" opacity="0.8" style={{ pointerEvents: 'auto', cursor: 'move' }}
                        onMouseDown={(e) => { e.preventDefault(); draggingRef.current = { type: 'threshold', point: 'p1' }; }} />
                      <circle cx={x2} cy={y2} r="12" fill="#00ff00" opacity="0.8" style={{ pointerEvents: 'auto', cursor: 'move' }}
                        onMouseDown={(e) => { e.preventDefault(); draggingRef.current = { type: 'threshold', point: 'p2' }; }} />
                    </>
                  );
                })()}
              </svg>
              {/* Invisible canvas for capturing */}
              <canvas ref={canvasRef} style={{ display: 'none' }} />

              <div className="capture-controls">
                <button className="btn btn-true" onClick={addTrueExample}>+ Capture TRUE Example</button>
                <button className="btn btn-false" onClick={addFalseExample}>+ Capture FALSE Example</button>
                <button className="btn" style={{ backgroundColor: '#2d3748', color: 'white' }} onClick={addReferenceFrame}>📸 Capture Reference</button>
              </div>

              <div style={{ padding: '10px', backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: '8px', display: 'flex', gap: '15px', flexWrap: 'wrap', alignItems: 'center' }}>
                <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  <input type="checkbox" checked={useBbox} onChange={e => setUseBbox(e.target.checked)} />
                  Draw Region Box
                </label>
                {useBbox && ['x', 'y', 'w', 'h'].map(k => (
                  <label key={k} style={{ display: 'flex', gap: '5px' }}>
                    {k.toUpperCase()}:
                    <input type="number" step="0.05" value={bbox[k]} onChange={e => setBbox({ ...bbox, [k]: parseFloat(e.target.value) || 0 })} style={{ width: '60px' }} />
                  </label>
                ))}

                <label style={{ display: 'flex', gap: '5px', alignItems: 'center', marginLeft: '10px' }}>
                  <input type="checkbox" checked={useThreshold} onChange={e => setUseThreshold(e.target.checked)} />
                  Draw Target Line
                </label>
                {useThreshold && ['x1', 'y1', 'x2', 'y2'].map(k => (
                  <label key={k} style={{ display: 'flex', gap: '5px' }}>
                    {k.toUpperCase()}:
                    <input type="number" step="0.05" value={threshold[k]} onChange={e => setThreshold({ ...threshold, [k]: parseFloat(e.target.value) || 0 })} style={{ width: '60px' }} />
                  </label>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="examples-section card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
            <h2 style={{ marginBottom: 0 }}>2. Few-Shot Examples ({trueExamples.length} True, {falseExamples.length} False)</h2>
            <button
              className="btn"
              style={{ backgroundColor: '#475569', color: 'white', padding: '0.5rem 1rem' }}
              onClick={exportExamplesZip}
              disabled={trueExamples.length === 0 && falseExamples.length === 0}
            >
              📦 Download ZIP
            </button>
          </div>
          <div className="gallery">
            {referenceFrame && (
              <div className="example-item" style={{ borderColor: '#2d3748', borderWidth: '3px' }}>
                <span className="badge" style={{ backgroundColor: '#2d3748' }}>REF / IMAGE A</span>
                <img src={referenceFrame} alt="Reference Example" />
                <button className="btn-remove" onClick={() => setReferenceFrame(null)}>✕</button>
              </div>
            )}
            {trueExamples.map((ex, i) => (
              <div key={`t-${i}`} className="example-item true-item">
                <span className="badge badge-true">TRUE</span>
                <img src={ex} alt="True Example" />
                <button className="btn-remove" onClick={() => removeExample('true', i)}>✕</button>
              </div>
            ))}
            {falseExamples.map((ex, i) => (
              <div key={`f-${i}`} className="example-item false-item">
                <span className="badge badge-false">FALSE</span>
                <img src={ex} alt="False Example" />
                <button className="btn-remove" onClick={() => removeExample('false', i)}>✕</button>
              </div>
            ))}
          </div>
          {trueExamples.length === 0 && falseExamples.length === 0 && (
            <p className="placeholder-text">Play the video and capture frames to build your few-shot examples.</p>
          )}
        </section>

        <section className="test-section card">
          <h2>3. Prompt & Test</h2>
          <textarea
            className="prompt-area"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={5}
          />

          <div className="test-action">
            <button
              className="btn btn-test"
              onClick={runTest}
              disabled={isTesting || !videoUrl}
            >
              {isTesting ? "Evaluating..." : "▶ Test Current Frame Live"}
            </button>
          </div>

          {testResult && (
            <div className={`result-card ${testResult.conclusion}`}>
              <div className="result-header">
                <h3>Result: {testResult.conclusion}</h3>
              </div>
              <div className="result-body">
                <div className="result-img">
                  <p>Tested Frame</p>
                  <img src={testFrame} alt="Test Frame" />
                </div>
                <div className="result-text">
                  <p><strong>{engine === 'gemini' ? 'Gemini 2.5' : 'Classic CV'} Output:</strong></p>
                  <blockquote>{testResult.text}</blockquote>
                </div>
              </div>
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

export default App
