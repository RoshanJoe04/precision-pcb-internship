const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load secrets from the repo-root .env for local runs (Node >= 20.12).
// In Docker, docker-compose passes the same variables in, so no file is needed.
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
}

const app = express();

// Only the dashboard may call this API from a browser. With cors() wide open,
// any web page the operator visited could fetch() the DELETE routes.
// CORS_ORIGINS is a comma-separated list; the default is the Vite dev server.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({ origin: CORS_ORIGINS }));
app.use(express.json());

// Optional shared secret for destructive routes. When ADMIN_TOKEN is set,
// DELETE requests must send it in the X-Admin-Token header.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
function tokenMatches(given) {
    // Constant-time compare so the token can't be guessed byte by byte from timing.
    const a = crypto.createHash('sha256').update(String(given || '')).digest();
    const b = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
    return crypto.timingSafeEqual(a, b);
}
function requireAdmin(req, res, next) {
    if (ADMIN_TOKEN && !tokenMatches(req.get('x-admin-token'))) {
        return res.status(401).json({ success: false, error: "Admin token required." });
    }
    return next();
}

// File upload buffer
const storage = multer.memoryStorage();
// Cap uploads: memoryStorage buffers the whole file in RAM, so an unbounded
// upload can exhaust the process's memory.
const upload = multer({ storage: storage, limits: { fileSize: 20 * 1024 * 1024 } });

// busboy decodes multipart filenames as latin1, which turns e.g. "café.png"
// into mojibake. Re-decode as UTF-8 when that round-trips cleanly.
function decodeFilename(name) {
    const utf8 = Buffer.from(name || '', 'latin1').toString('utf8');
    return utf8.includes('\uFFFD') ? name : utf8;
}

// Without a timeout a stalled AI service hangs the request (and keeps the
// upload buffered in memory) forever.
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 60000;

// MongoDB connection string comes from the environment, never from source code.
const MONGO_URI = process.env.MONGO_URI;

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';

let inMemoryDbFallback = []; // In-memory fallback for offline environments
// Cap the fallback so a long run without MongoDB can't grow it without bound.
const MAX_IN_MEMORY_LOGS = 1000;

// Live connection state. A one-time flag set when the first connect resolved
// stayed true after Atlas dropped, so every request then waited out
// mongoose's 10 s command buffering before falling back.
const isDbConnected = () => mongoose.connection.readyState === 1;
// Fail fast instead of queueing commands while disconnected.
mongoose.set('bufferCommands', false);

if (!MONGO_URI) {
    console.warn("MONGO_URI is not set; using in-memory fallback. Copy .env.example to .env and fill it in.");
} else {
    mongoose.connection.on('connected', () => {
        console.log("MongoDB connected.");
        startFlush();
    });
    mongoose.connection.on('disconnected', () => {
        console.warn("MongoDB disconnected; using in-memory fallback until it reconnects.");
    });
    mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 })
      .catch(err => {
          console.error("MongoDB connection failed, using in-memory fallback.", err.message);
      });
}

// Scan log schema
const ScanLogSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now },
    filename: String,
    defectsDetected: Number,
    defects: [{
        classId: Number,
        className: String,
        confidence: Number,
        box: [Number] // [x1, y1, x2, y2]
    }],
    inferenceTimeMs: Number
});
const ScanLog = mongoose.model('ScanLog', ScanLogSchema);

// Scans saved in memory while the DB was unavailable are written to MongoDB
// once it is reachable, so they are not hidden from History/Analytics later.
// The running flush, if any. Deletes wait for it: otherwise an insertMany
// still in flight could write a just-deleted scan back into MongoDB.
let flushPromise = null;
async function flushFallbackToDb() {
    if (inMemoryDbFallback.length === 0 || !isDbConnected()) return;
    const pending = [...inMemoryDbFallback];
    const failedIds = new Set();
    try {
        await ScanLog.insertMany(pending, { ordered: false });
    } catch (err) {
        // With ordered:false the other documents are still inserted. Duplicate
        // _ids (code 11000) mean "already in the DB" and count as flushed;
        // any other per-document error keeps that record in memory.
        const writeErrors = (err && err.writeErrors) || [];
        if (writeErrors.length === 0) {
            console.error("Could not move in-memory scans to MongoDB:", err && err.message);
            return;
        }
        writeErrors
            .filter(e => e.code !== 11000)
            .forEach(e => {
                const doc = pending[e.index];
                if (doc) failedIds.add(doc._id.toString());
            });
    }
    const flushedIds = new Set(
        pending.map(l => l._id.toString()).filter(id => !failedIds.has(id)));
    inMemoryDbFallback = inMemoryDbFallback.filter(l => !flushedIds.has(l._id.toString()));
    console.log(`Moved ${flushedIds.size} in-memory scan(s) to MongoDB.`);
}
// Start a flush unless one is running. Never rejects: an unhandled rejection
// here would crash the process on Node >= 15.
function startFlush() {
    if (!flushPromise) {
        flushPromise = flushFallbackToDb()
            .catch(err => console.error("In-memory flush failed:", err && err.message))
            .finally(() => { flushPromise = null; });
    }
    return flushPromise;
}
const waitForFlush = () => flushPromise || Promise.resolve();

// True when a database is configured but currently unreachable. Deletes must
// fail then: clearing only memory and answering "success" let the records
// come back as soon as MongoDB reconnected.
const dbConfiguredButDown = () => Boolean(MONGO_URI) && !isDbConnected();

const byNewest = (a, b) => new Date(b.timestamp) - new Date(a.timestamp);

// Helper function to return combined or fallback data
async function getLogs() {
    let dbLogs = [];
    startFlush();  // retry moving any in-memory scans (not awaited)
    if (isDbConnected()) {
        try {
            dbLogs = await ScanLog.find().sort({ timestamp: -1 }).limit(30).lean();
        } catch (err) {
            console.error("Database query failed, using in-memory logs:", err.message);
        }
    }
    // Merge: records that only exist in memory must still be visible. While
    // a flush is running a record can be in both, so de-duplicate by _id.
    const dbIds = new Set(dbLogs.map(l => l._id.toString()));
    const memOnly = inMemoryDbFallback.filter(l => !dbIds.has(l._id.toString()));
    return [...dbLogs, ...memOnly].sort(byNewest).slice(0, 30);
}

// POST /api/scan — Upload and inspect an image
app.post('/api/scan', upload.single('pcb_image'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: "No image file provided." });
    }
    const filename = decodeFilename(req.file.originalname);

    try {
        // Forward image to AI service
        const form = new FormData();
        form.append('image', req.file.buffer, {
            filename,
            contentType: req.file.mimetype
        });

        // Send to inference service
        console.log(`Forwarding '${filename}' to AI pipeline...`);
        const pythonResponse = await axios.post(`${AI_SERVICE_URL}/predict`, form, {
            headers: form.getHeaders(),
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: AI_TIMEOUT_MS
        });

        if (pythonResponse.data.success) {
            const aiData = pythonResponse.data;
            const logPayload = {
                timestamp: new Date(),
                filename,
                defectsDetected: aiData.defect_count,
                defects: aiData.defects.map(d => ({
                    classId: d.class_id,
                    className: d.class_name,
                    confidence: d.confidence,
                    box: d.box
                })),
                inferenceTimeMs: aiData.latencies.total_ms
            };

            // C. Save scan log to active database or in-memory fallback
            let savedEntry = null;
            if (isDbConnected()) {
                try {
                    savedEntry = await ScanLog.create(logPayload);
                } catch (dbErr) {
                    console.error("Failed to log scan to MongoDB, fallback active:", dbErr.message);
                }
            }
            
            if (!savedEntry) {
                // Generate simulated ObjectId for fallback consistency
                const mockId = new mongoose.Types.ObjectId();
                savedEntry = { _id: mockId, ...logPayload };
                inMemoryDbFallback.unshift(savedEntry);
                if (inMemoryDbFallback.length > MAX_IN_MEMORY_LOGS) {
                    inMemoryDbFallback.length = MAX_IN_MEMORY_LOGS;
                }
            }

            // D. Dispatch processed metrics back to React frontend
            return res.json({
                success: true,
                logId: savedEntry._id,
                annotatedImage: aiData.annotated_image,
                defectCount: aiData.defect_count,
                defects: aiData.defects,
                imageSize: aiData.image_size,
                latencies: aiData.latencies
            });
        } else {
            return res.status(500).json({ success: false, error: pythonResponse.data.error });
        }

    } catch (networkError) {
        // axios throws for non-2xx too: if the AI service answered (e.g. 400
        // for a bad image, 500 for an inference error), pass its message on
        // instead of claiming the service is unreachable.
        const upstream = networkError.response && networkError.response.data;
        if (upstream && upstream.error) {
            console.error("AI service returned an error:", upstream.error);
            // A 4xx (bad image, too many pixels) is the client's fault: pass it
            // through. Only upstream 5xx means the gateway's dependency failed.
            const upStatus = networkError.response.status;
            const status = upStatus >= 400 && upStatus < 500 ? upStatus : 502;
            return res.status(status).json({ success: false, error: upstream.error });
        }
        if (networkError.code === 'ECONNABORTED' || networkError.code === 'ETIMEDOUT') {
            console.error("AI service timed out:", networkError.message);
            return res.status(504).json({ success: false, error: "AI microservice timed out." });
        }
        console.error("Communications failure with Python backend:", networkError.message);
        return res.status(502).json({ success: false, error: "AI microservice pipeline currently unreachable." });
    }
});

// 2. GET route: Retrieve history logs
app.get('/api/logs', async (req, res) => {
    try {
        const logs = await getLogs();
        return res.json({ success: true, logs });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 3. GET route: Retrieve aggregated statistics dashboard
app.get('/api/stats', async (req, res) => {
    try {
        let totalScans = 0;
        let cleanScans = 0;
        let totalLatency = 0;
        let defectCounts = {
            missing_hole: 0,
            mouse_bite: 0,
            open_circuit: 0,
            short: 0,
            spur: 0,
            spurious_copper: 0
        };

        // A record mid-flush would be counted in both MongoDB and memory.
        await waitForFlush();
        if (isDbConnected()) {
            try {
                totalScans = await ScanLog.countDocuments();
                cleanScans = await ScanLog.countDocuments({ defectsDetected: 0 });
                
                const avgLatencyRes = await ScanLog.aggregate([
                    { $group: { _id: null, avgLatency: { $avg: "$inferenceTimeMs" } } }
                ]);
                totalLatency = avgLatencyRes.length > 0 ? avgLatencyRes[0].avgLatency * totalScans : 0;

                const categoryAggregation = await ScanLog.aggregate([
                    { $unwind: "$defects" },
                    { $group: { _id: "$defects.className", count: { $sum: 1 } } }
                ]);

                categoryAggregation.forEach(cat => {
                    if (Object.hasOwn(defectCounts, cat._id)) {
                        defectCounts[cat._id] = cat.count;
                    }
                });
            } catch (dbErr) {
                console.error("DB aggregation failed, defaulting to in-memory stats calculation:", dbErr.message);
                // Reset everything a partially-completed query may have filled
                // in, otherwise the in-memory pass below adds on top of stale
                // DB numbers (e.g. cleanScans > totalScans).
                totalScans = 0;
                cleanScans = 0;
                totalLatency = 0;
                Object.keys(defectCounts).forEach(k => { defectCounts[k] = 0; });
            }
        }

        // Add scans that exist only in memory (DB down when they were taken,
        // not yet flushed). Previously these were ignored whenever the DB had
        // at least one document.
        totalScans += inMemoryDbFallback.length;
        inMemoryDbFallback.forEach(log => {
            if (log.defectsDetected === 0) cleanScans++;
            totalLatency += log.inferenceTimeMs || 0;
            (log.defects || []).forEach(def => {
                if (Object.hasOwn(defectCounts, def.className)) {
                    defectCounts[def.className]++;
                }
            });
        });

        const avgLatency = totalScans > 0 ? (totalLatency / totalScans) : 0;
        const yieldRate = totalScans > 0 ? ((cleanScans / totalScans) * 100) : 100;

        return res.json({
            success: true,
            stats: {
                totalScans,
                cleanScans,
                defectiveScans: totalScans - cleanScans,
                yieldRate: round(yieldRate, 2),
                avgLatencyMs: round(avgLatency, 2),
                defectDistribution: defectCounts
            }
        });

    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 4. DELETE route: Clear specific log
app.delete('/api/logs/:id', requireAdmin, async (req, res) => {
    const logId = req.params.id;
    try {
        await waitForFlush();
        if (dbConfiguredButDown()) {
            return res.status(503).json({ success: false, error: "Database unavailable; record not deleted." });
        }
        let deleted = false;
        if (isDbConnected() && mongoose.isValidObjectId(logId)) {
            try {
                const resDb = await ScanLog.findByIdAndDelete(logId);
                if (resDb) deleted = true;
            } catch (dbErr) {
                console.error("Database deletion failed:", dbErr.message);
                return res.status(500).json({ success: false, error: "Database deletion failed: " + dbErr.message });
            }
        }
        
        // Always check in-memory list as well
        const initialLen = inMemoryDbFallback.length;
        inMemoryDbFallback = inMemoryDbFallback.filter(log => log._id.toString() !== logId);
        if (inMemoryDbFallback.length < initialLen) deleted = true;

        if (deleted) {
            return res.json({ success: true, message: "System Record erased." });
        } else {
            return res.status(404).json({ success: false, message: "Inspection record not found." });
        }
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 5. DELETE route: Wipe all logs
app.delete('/api/logs', requireAdmin, async (req, res) => {
    try {
        await waitForFlush();
        if (dbConfiguredButDown()) {
            return res.status(503).json({ success: false, error: "Database unavailable; history not cleared." });
        }
        if (isDbConnected()) {
            try {
                await ScanLog.deleteMany({});
            } catch (dbErr) {
                // Report the failure: answering success here made the UI say
                // "cleared" while every record was still stored.
                console.error("Database purge failed:", dbErr.message);
                return res.status(500).json({ success: false, error: "Database purge failed: " + dbErr.message });
            }
        }
        inMemoryDbFallback = [];
        return res.json({ success: true, message: "Scan archive database successfully cleared." });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

function round(val, places) {
    const factor = Math.pow(10, places);
    return Math.round(val * factor) / factor;
}

// JSON error handler (e.g. multer's LIMIT_FILE_SIZE). Express's default
// handler answers with an HTML page, which the frontend cannot parse.
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({ success: false, error: err.message });
    }
    // Errors that carry an HTTP status (e.g. express.json()'s 400 for a
    // malformed body) keep it instead of becoming a 500.
    const status = err.status || err.statusCode;
    if (status >= 400 && status < 500) {
        return res.status(status).json({ success: false, error: err.message });
    }
    console.error("Unhandled error:", err);
    return res.status(500).json({ success: false, error: "Internal server error." });
});

// Honour PORT (set in .env.example and the Dockerfile) instead of ignoring it.
const PORT = Number(process.env.PORT) || 5000;
app.listen(PORT, () => console.log(`MERN Router running actively on Port ${PORT}`));