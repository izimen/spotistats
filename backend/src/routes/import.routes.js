/**
 * Import Routes
 * Endpoints for streaming history import with file upload support
 */
const express = require('express');
const multer = require('multer');
const router = express.Router();
const { protect } = require('../middleware/protect');
const { importLimiter, apiLimiter } = require('../middleware/rateLimiter');
const { AppError } = require('../middleware/errorHandler');
const { jsonSizeLimit } = require('../utils/validation');
const importController = require('../controllers/importController');
const { auditMiddleware, AUDIT_EVENTS } = require('../services/auditService');

// Configure multer for file uploads
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        files: 1,
        fields: 5,
        fileSize: 50 * 1024 * 1024 // SEC-009: Reduced from 200MB to 50MB (Cloud Run has 512MB RAM)
    },
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/json' || file.originalname.endsWith('.json')) {
            cb(null, true);
        } else {
            cb(new AppError('Only JSON files are allowed', 400, 'InvalidFile'), false);
        }
    }
});

// All import routes require authentication
router.use(protect);

// Upload JSON data in request body
router.post('/upload',
    jsonSizeLimit(50 * 1024 * 1024), // SEC-009: Reduced from 100MB to 50MB
    importLimiter, // Rate limit: 1 per 15 minutes
    auditMiddleware(AUDIT_EVENTS.IMPORT_STARTED, (req) => ({
        source: 'body',
        contentLength: req.get('Content-Length')
    })),
    importController.uploadHistory
);

// Upload JSON file (multipart/form-data)
router.post('/file',
    importLimiter,
    upload.single('file'),
    auditMiddleware(AUDIT_EVENTS.IMPORT_STARTED, (req) => ({
        source: 'file',
        filename: req.file?.originalname,
        filesize: req.file?.size
    })),
    importController.uploadFile
);

// Get import status and history
router.get('/status', apiLimiter, importController.getImportStatus);

// Get aggregated statistics from imported data
router.get('/stats', apiLimiter, importController.getHistoryStats);

// Get specific import by ID (MUST be after /stats to avoid matching 'stats' as :id)
router.get('/:id', apiLimiter, importController.getImportById);

// Delete all imported history (GDPR) - SENSITIVE OPERATION
router.delete('/history',
    apiLimiter,
    auditMiddleware(AUDIT_EVENTS.HISTORY_DELETED),
    importController.deleteHistory
);

module.exports = router;
