import { Router } from 'express'
import multer from 'multer'
import { extractAlbumInfo, analyzeAlbumBounds, AlbumBoundsAnalysis } from '../lib/claude'
import { searchRelease, MusicBrainzRelease } from '../lib/musicbrainz'
import { processAlbumImage } from '../lib/image-processing'

const router = Router()

// Configure multer for memory storage (we'll convert to base64)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (_req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Invalid file type. Only JPEG, PNG, GIF, and WebP are allowed.'))
    }
  },
})

export type PreprocessingResult = {
  applied: boolean
  processedImageDataUrl: string | null
  analysis: {
    albumDetected: boolean
    rotationDegrees: number
    confidence: 'high' | 'medium' | 'low'
  }
}

export type RecognizeResponse = {
  success: boolean
  extraction: {
    title: string | null
    artist: string | null
    confidence: 'high' | 'medium' | 'low'
  }
  metadata: MusicBrainzRelease | null
  preprocessing?: PreprocessingResult
  error?: string
}

router.post('/', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        extraction: { title: null, artist: null, confidence: 'low' },
        metadata: null,
        error: 'No image file provided',
      } satisfies RecognizeResponse)
    }

    // Convert image to base64
    const originalImageBase64 = req.file.buffer.toString('base64')
    const originalMimeType = req.file.mimetype
    console.log(`File received: ${req.file.originalname} | ${req.file.size} bytes | ${originalMimeType} | base64 length: ${originalImageBase64.length}`)

    let preprocessing: PreprocessingResult = {
      applied: false,
      processedImageDataUrl: null,
      analysis: {
        albumDetected: false,
        rotationDegrees: 0,
        confidence: 'low',
      },
    }

    // Steps 1+3 in parallel: bounds analysis and extraction on the original image run simultaneously
    console.log('Running bounds analysis and extraction in parallel...')
    const [boundsResult, extractionResult] = await Promise.allSettled([
      analyzeAlbumBounds(originalImageBase64, originalMimeType),
      extractAlbumInfo(originalImageBase64, originalMimeType),
    ])

    const boundsAnalysis: AlbumBoundsAnalysis = boundsResult.status === 'fulfilled'
      ? boundsResult.value
      : { albumDetected: false, boundingBox: null, rotationDegrees: 0, confidence: 'low' }

    if (boundsResult.status === 'rejected') {
      console.error('Bounds analysis failed:', boundsResult.reason)
    } else {
      console.log('Bounds analysis:', boundsAnalysis)
    }

    preprocessing.analysis = {
      albumDetected: boundsAnalysis.albumDetected,
      rotationDegrees: boundsAnalysis.rotationDegrees,
      confidence: boundsAnalysis.confidence,
    }

    // If extraction threw, propagate the error (it's caught by the outer try/catch)
    if (extractionResult.status === 'rejected') {
      throw extractionResult.reason
    }

    let extraction = extractionResult.value
    console.log('Initial extraction result:', extraction)

    // Step 2 (optional): If bounds were detected with high confidence and extraction was uncertain,
    // preprocess the image and re-extract for better accuracy
    if (
      boundsAnalysis.albumDetected &&
      boundsAnalysis.confidence !== 'low' &&
      extraction.confidence === 'low'
    ) {
      console.log('Low-confidence extraction + good bounds — trying preprocessed image...')
      const processingResult = await processAlbumImage(req.file.buffer, originalMimeType, boundsAnalysis)

      if (processingResult.success && processingResult.processedImageBase64) {
        preprocessing.applied = true
        preprocessing.processedImageDataUrl = `data:${processingResult.mimeType};base64,${processingResult.processedImageBase64}`
        const refined = await extractAlbumInfo(processingResult.processedImageBase64, processingResult.mimeType)
        console.log('Refined extraction result:', refined)
        if (refined.title || refined.artist) extraction = refined
      }
    }

    // If we couldn't extract anything useful, return early
    if (!extraction.title && !extraction.artist) {
      return res.json({
        success: false,
        extraction,
        metadata: null,
        preprocessing,
        error: 'Could not identify album from image',
      } satisfies RecognizeResponse)
    }

    // Step 4: Look up metadata from MusicBrainz
    let metadata: MusicBrainzRelease | null = null
    if (extraction.title) {
      console.log('Looking up metadata from MusicBrainz...')
      metadata = await searchRelease(
        extraction.title,
        extraction.artist || ''
      )
      console.log('MusicBrainz result:', metadata ? 'Found' : 'Not found')
    }

    return res.json({
      success: true,
      extraction,
      metadata,
      preprocessing,
    } satisfies RecognizeResponse)
  } catch (error) {
    console.error('Recognition error:', error)
    return res.status(500).json({
      success: false,
      extraction: { title: null, artist: null, confidence: 'low' },
      metadata: null,
      error: error instanceof Error ? error.message : 'Unknown error',
    } satisfies RecognizeResponse)
  }
})

export default router
