const asyncHandler = require('express-async-handler');
const Resume = require('../models/Resume');
const cloudinary = require('../utils/cloudinary');
const fs = require('fs');
const path = require('path');
const { parseDocument } = require('../services/documentParser');
const { analyzeResumeDeterministic, validateResumeDocument } = require('../services/atsEngine');
const emailService = require('../services/emailService');

// Helper: generate signed inline view/download URL for raw Cloudinary assets
// (Cloudinary free-tier accounts restrict unauthenticated raw/upload PDF delivery with 401 ACL failure)
const getSignedResumeUrl = (rawUrl, fileName) => {
    if (!rawUrl) return rawUrl;
    const isCloudinaryCreds = Boolean(
        process.env.CLOUDINARY_URL ||
        (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET)
    );
    if (rawUrl.includes('cloudinary.com') && (rawUrl.includes('raw/authenticated') || rawUrl.includes('raw/upload')) && isCloudinaryCreds) {
        try {
            const deliveryType = rawUrl.includes('raw/authenticated') ? 'authenticated' : 'upload';
            const matches = rawUrl.match(/resumes\/[^?#]+/);
            const publicId = matches ? decodeURIComponent(matches[0]) : `resumes/${fileName}`;
            const hasExt = /\.[a-z0-9]{2,5}$/i.test(publicId || '');
            const fallbackExt = path.extname(fileName || '').replace('.', '').toLowerCase() || 'pdf';
            return cloudinary.utils.private_download_url(publicId, hasExt ? '' : fallbackExt, {
                resource_type: 'raw',
                type: deliveryType,
                attachment: false, // Render inline in mobile & desktop browsers
                expires_at: Math.floor(Date.now() / 1000) + 7200 // 2 hours validity
            });
        } catch (e) {
            console.error('Error generating Cloudinary signed download URL:', e);
        }
    }
    return rawUrl;
};

// @desc    Get user resumes
// @route   GET /api/resumes
// @access  Private
const getResumes = asyncHandler(async (req, res) => {
    const resumes = await Resume.find({ user: req.user._id })
        .sort({ createdAt: -1 })
        .lean();
    const formatted = resumes.map(r => ({
        ...r,
        healthScore: r.healthScore ?? r.atsScore ?? 75,
        resumeUrl: getSignedResumeUrl(r.resumeUrl, r.fileName)
    }));
    res.json(formatted);
});

// @desc    Upload resume with deterministic ATS analysis
// @route   POST /api/resumes
// @access  Private
const uploadResume = asyncHandler(async (req, res) => {
    let uploadedFile = req.file;

    // Support direct JSON base64 fallback for mobile browsers/proxies that drop multipart/form-data
    if (!uploadedFile && req.body && req.body.fileBase64) {
        const rawBase64 = String(req.body.fileBase64).replace(/^data:[^;]+;base64,/, '').trim();
        if (rawBase64) {
            const buffer = Buffer.from(rawBase64, 'base64');
            uploadedFile = {
                buffer,
                originalname: req.body.fileName || req.body.name || 'resume.pdf',
                mimetype: req.body.mimeType || 'application/pdf',
                size: buffer.length
            };
        }
    }

    if (!uploadedFile || !uploadedFile.buffer || uploadedFile.buffer.length === 0) {
        res.status(400);
        throw new Error('Please select a file to upload.');
    }

    if (uploadedFile.size > 15 * 1024 * 1024) {
        res.status(400);
        throw new Error('File exceeds 10MB limit. Please upload a smaller document.');
    }

    // Inspect file buffer magic bytes:
    // PDF starts with %PDF (0x25, 0x50, 0x44, 0x46)
    // DOCX/ZIP starts with PK (0x50, 0x4B)
    const isPdfMagic = uploadedFile.buffer.slice(0, 4).toString() === '%PDF';
    const isDocxMagic = uploadedFile.buffer.slice(0, 2).toString() === 'PK';
    const originalExt = path.extname(uploadedFile.originalname || '').toLowerCase();
    const isValidExt = ['.pdf', '.docx', '.doc', '.txt'].includes(originalExt);

    if (!isPdfMagic && !isDocxMagic && !isValidExt) {
        res.status(400);
        throw new Error('Invalid file format. Please upload a valid PDF or Word document (.pdf, .docx, .doc).');
    }

    let cleanFileName = (uploadedFile.originalname || 'resume.pdf')
        .replace(/\s+/g, '_')
        .replace(/[^a-zA-Z0-9_.-]/g, '');

    if (!cleanFileName || cleanFileName === '.' || cleanFileName.startsWith('.')) {
        cleanFileName = `resume_${Date.now()}${originalExt || (isPdfMagic ? '.pdf' : '.docx')}`;
    }

    let resumeUrl;

    // Parse the document content and inspect for structural layout anomalies
    const parsedDoc = await parseDocument(uploadedFile.buffer, uploadedFile.mimetype, uploadedFile.originalname);

    // Reject non-resume documents (study notes, exam answers, invoices, reports, etc.)
    const docValidation = validateResumeDocument(parsedDoc.text, uploadedFile.originalname, parsedDoc.wordCount);
    if (!docValidation.isResume) {
        res.status(400);
        throw new Error(docValidation.reason || 'This file does not appear to be a resume. Please upload a valid PDF or Word resume.');
    }

    // Run pure deterministic ATS Resume Health engine
    const atsResult = analyzeResumeDeterministic(
        parsedDoc.text,
        '', // Initial upload has no target JD
        parsedDoc.formatAnomalies,
        parsedDoc.wordCount,
        parsedDoc.pageCount
    );

    const isCloudinaryConfigured = Boolean(
        process.env.CLOUDINARY_URL ||
        (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET)
    );

    if (isCloudinaryConfigured) {
        try {
            const resourceType = 'raw';
            let finalPublicId = cleanFileName;
            const ext = originalExt || (isPdfMagic ? '.pdf' : isDocxMagic ? '.docx' : '.pdf');
            if (ext && !finalPublicId.toLowerCase().endsWith(ext)) {
                finalPublicId += ext;
            }

            const uploadFromBuffer = (buffer) => {
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                        reject(new Error('Cloudinary upload timed out after 15s'));
                    }, 15000);

                    const stream = cloudinary.uploader.upload_stream(
                        {
                            folder: 'resumes',
                            resource_type: resourceType,
                            type: 'upload',
                            public_id: finalPublicId,
                            use_filename: true,
                            unique_filename: true
                        },
                        (error, result) => {
                            clearTimeout(timer);
                            if (error) {
                                console.error('Cloudinary Upload Error:', error);
                                reject(error);
                            } else {
                                resolve(result);
                            }
                        }
                    );
                    const Readable = require('stream').Readable;
                    const bufferStream = new Readable();
                    bufferStream.push(buffer);
                    bufferStream.push(null);
                    bufferStream.pipe(stream);
                });
            };

            const result = await uploadFromBuffer(uploadedFile.buffer);

            resumeUrl = result.secure_url || cloudinary.url(result.public_id, {
                resource_type: 'raw',
                type: 'upload',
                secure: true,
                version: result.version
            });
        } catch (error) {
            console.warn('[ResumeUpload] Cloudinary upload notice:', error.message, '- Falling back to local storage');
            // Safe fallback: Save file to local uploads directory
            const uploadDir = path.join(__dirname, '../uploads');
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }
            const uniqueFilename = `${Date.now()}-${cleanFileName}`;
            const localFilePath = path.join(uploadDir, uniqueFilename);
            fs.writeFileSync(localFilePath, uploadedFile.buffer);

            const protocol = req.protocol;
            const host = req.get('host');
            resumeUrl = `${protocol}://${host}/uploads/${uniqueFilename}`;
            console.log('Saved resume locally to:', localFilePath);
        }
    } else {
        // Fallback: Save file to local uploads directory
        const uploadDir = path.join(__dirname, '../uploads');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        const uniqueFilename = `${Date.now()}-${cleanFileName}`;
        const localFilePath = path.join(uploadDir, uniqueFilename);
        fs.writeFileSync(localFilePath, uploadedFile.buffer);

        const protocol = req.protocol;
        const host = req.get('host');
        resumeUrl = `${protocol}://${host}/uploads/${uniqueFilename}`;
        console.log('Saved resume locally to:', localFilePath);
    }

    const { name } = req.body;
    const sizeInMB = (uploadedFile.size / 1024 / 1024).toFixed(2);

    console.log(`Deterministic ATS Health Score for ${uploadedFile.originalname}: ${atsResult.healthScore}/100`);

    const resume = await Resume.create({
        user: req.user._id,
        name: name || uploadedFile.originalname,
        fileName: uploadedFile.originalname,
        size: `${sizeInMB} MB`,
        fileHash: atsResult.fileHash,
        extractedText: parsedDoc.text,
        atsScore: atsResult.overallScore,
        healthScore: atsResult.healthScore,
        matchScore: null,
        healthBreakdown: atsResult.healthBreakdown,
        matchBreakdown: {},
        deductions: atsResult.deductions,
        recognizedSkills: atsResult.recognizedSkills,
        matchedKeywords: [],
        missingKeywords: [],
        bulletFixes: atsResult.bulletFixes,
        formatAnomalies: parsedDoc.formatAnomalies,
        scoreHistory: [{
            date: new Date(),
            score: atsResult.healthScore,
            healthScore: atsResult.healthScore,
            matchScore: null,
            scoreType: 'Health',
            targetRole: 'Initial ATS Health Screen'
        }],
        status: 'Analyzed',
        resumeUrl: resumeUrl
    });

    if (resume) {
        emailService.sendAtsReportReadyEmail(req.user, resume, {
            score: atsResult.healthScore ?? atsResult.overallScore,
            deductions: atsResult.deductions
        }).catch(err => {
            console.error('[EmailService] Failed to send ATS Report Ready email:', err.message);
        });

        const responseResume = resume.toObject();
        responseResume.resumeUrl = getSignedResumeUrl(resume.resumeUrl, resume.fileName);
        res.status(201).json(responseResume);
    } else {
        res.status(400);
        throw new Error('Invalid resume data');
    }
});

// @desc    Calculate deterministic ATS score against target job description
// @route   POST /api/resumes/:id/score
// @access  Private
const scoreResumeAgainstJob = asyncHandler(async (req, res) => {
    const resume = await Resume.findById(req.params.id);

    if (!resume) {
        res.status(404);
        throw new Error('Resume not found');
    }

    if (resume.user.toString() !== req.user._id.toString()) {
        res.status(401);
        throw new Error('User not authorized');
    }

    const { jobDescription = '', targetRole = '' } = req.body;

    const resumeText = resume.extractedText || resume.name || '';
    const formatAnomalies = resume.formatAnomalies || [];
    const wordCount = resumeText.split(/\s+/).filter(Boolean).length;
    const pageCount = Math.max(1, Math.ceil(wordCount / 450));

    const atsResult = analyzeResumeDeterministic(
        resumeText,
        jobDescription,
        formatAnomalies,
        wordCount,
        pageCount
    );

    resume.targetRole = targetRole || resume.targetRole || '';
    resume.targetJobDescription = jobDescription;
    resume.healthScore = atsResult.healthScore;
    resume.matchScore = atsResult.matchScore;
    resume.atsScore = atsResult.overallScore;
    resume.healthBreakdown = atsResult.healthBreakdown;
    resume.matchBreakdown = atsResult.matchBreakdown || {};
    resume.deductions = atsResult.deductions;
    resume.matchedKeywords = atsResult.matchedKeywords;
    resume.missingKeywords = atsResult.missingKeywords;
    resume.recognizedSkills = atsResult.recognizedSkills;

    if (atsResult.bulletFixes && atsResult.bulletFixes.length > 0) {
        resume.bulletFixes = atsResult.bulletFixes;
    }

    // Append to score history
    resume.scoreHistory.push({
        date: new Date(),
        score: atsResult.overallScore,
        healthScore: atsResult.healthScore,
        matchScore: atsResult.matchScore,
        scoreType: atsResult.matchScore !== null ? 'Combined' : 'Health',
        targetRole: targetRole || 'Target Role Match'
    });

    await resume.save();

    res.json(resume);
});

// @desc    Update bullet fix suggestion status (accept / reject)
// @route   PUT /api/resumes/:id/bullets/:index
// @access  Private
const updateBulletFixStatus = asyncHandler(async (req, res) => {
    const resume = await Resume.findById(req.params.id);

    if (!resume) {
        res.status(404);
        throw new Error('Resume not found');
    }

    if (resume.user.toString() !== req.user._id.toString()) {
        res.status(401);
        throw new Error('User not authorized');
    }

    const index = parseInt(req.params.index, 10);
    const { status } = req.body; // 'accepted' | 'rejected'

    if (resume.bulletFixes && resume.bulletFixes[index]) {
        resume.bulletFixes[index].status = status;
        await resume.save();
        res.json({ message: `Suggestion ${status}`, bulletFixes: resume.bulletFixes });
    } else {
        res.status(400);
        throw new Error('Bullet fix suggestion index not found');
    }
});

// @desc    Get score history for resume
// @route   GET /api/resumes/:id/history
// @access  Private
const getScoreHistory = asyncHandler(async (req, res) => {
    const resume = await Resume.findById(req.params.id).select('scoreHistory name');

    if (!resume) {
        res.status(404);
        throw new Error('Resume not found');
    }

    if (resume.user && resume.user.toString() !== req.user._id.toString()) {
        res.status(401);
        throw new Error('User not authorized');
    }

    res.json(resume.scoreHistory || []);
});

// @desc    Delete resume
// @route   DELETE /api/resumes/:id
// @access  Private
const deleteResume = asyncHandler(async (req, res) => {
    const resume = await Resume.findById(req.params.id);

    if (resume) {
        // Check if user owns the resume
        if (resume.user.toString() !== req.user._id.toString()) {
            res.status(401);
            throw new Error('User not authorized');
        }

        // Clean up local file if stored locally
        if (resume.resumeUrl && resume.resumeUrl.includes('/uploads/')) {
            const filename = resume.resumeUrl.split('/uploads/').pop();
            const localFilePath = path.join(__dirname, '../uploads', filename);
            if (fs.existsSync(localFilePath)) {
                try { fs.unlinkSync(localFilePath); } catch (e) { console.error('Failed to delete local file:', e); }
            }
        }

        await resume.deleteOne();
        res.json({ message: 'Resume removed' });
    } else {
        res.status(404);
        throw new Error('Resume not found');
    }
});

// @desc    Download or view resume file
// @route   GET /api/resumes/:id/file
// @route   GET /api/resumes/:id/download
// @access  Private
const downloadResume = asyncHandler(async (req, res) => {
    const resume = await Resume.findById(req.params.id);

    if (!resume) {
        res.status(404);
        throw new Error('Resume not found');
    }

    if (resume.user.toString() !== req.user._id.toString()) {
        res.status(401);
        throw new Error('Not authorized');
    }

    // 1. If local file stored in uploads
    if (resume.resumeUrl && resume.resumeUrl.includes('/uploads/')) {
        const filename = resume.resumeUrl.split('/uploads/')[1];
        const localPath = path.join(__dirname, '../uploads', filename);
        if (fs.existsSync(localPath)) {
            return res.sendFile(localPath);
        }
    }

    // 2. Generate signed URL for Cloudinary if authenticated
    const signedUrl = getSignedResumeUrl(resume.resumeUrl, resume.fileName);

    if (req.query.json === 'true' || req.headers.accept?.includes('application/json')) {
        return res.json({ url: signedUrl || resume.resumeUrl });
    }

    if (signedUrl) {
        return res.redirect(signedUrl);
    } else if (resume.resumeUrl) {
        return res.redirect(resume.resumeUrl);
    } else {
        res.status(404);
        throw new Error('Resume file unavailable');
    }
});

module.exports = {
    getResumes,
    uploadResume,
    scoreResumeAgainstJob,
    updateBulletFixStatus,
    getScoreHistory,
    deleteResume,
    downloadResume
};
