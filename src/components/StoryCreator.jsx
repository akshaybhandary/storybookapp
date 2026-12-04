import { useState } from 'react';
import { generateStoryContent, generatePageImage, analyzePersonPhoto } from '../services/aiProvider';

// One retry per illustration: a single failed generation used to leave a
// permanent placeholder page with no signal to the customer. A second
// attempt recovers most transient failures; a page that fails twice is
// still marked failed (image: null) and the viewer blocks print ordering
// for books with missing illustrations.
async function generatePageImageWithRetry(...args) {
    try {
        return await generatePageImage(...args);
    } catch (error) {
        console.warn('Illustration failed once, retrying:', error.message);
        return await generatePageImage(...args);
    }
}

/**
 * Generate images sequentially (for development or fallback)
 * Each API call stays under 26s Netlify timeout
 */
async function generateImagesSequentially(storyContent, photoPreview, childName, characterDescription, setProgress, setLoadingText) {
    const pages = [];
    const totalImages = storyContent.pages.length + 1;
    let completedImages = 0;
    let coverImageUrl = null;
    const locationAnchors = {};

    // Cover image
    setLoadingText('Creating cover illustration...');
    try {
        const coverUrl = await generatePageImage(
            `Create a stunning storybook cover illustration. The cover should show ${childName} as the main character in an exciting pose or scene that captures the essence of the story. Style: vibrant, child-friendly, professional children's book cover art. Leave calm, empty space at the top of the image - the title is printed there later. Do not render any title, words, or letters on the cover.`,
            0, photoPreview, childName, characterDescription,
            {
                characterOutfit: storyContent.characterOutfit,
                locations: storyContent.locations,
                currentLocation: storyContent.locations?.[0] || 'magical setting',
                characters: storyContent.characters || {},
                props: storyContent.props || {}
            },
            storyContent.childAge || '4-8'
        );
        coverImageUrl = coverUrl;
        pages.push({ pageNumber: 0, text: '', image: coverUrl, isCover: true });
    } catch (error) {
        console.warn('Cover generation failed:', error.message);
        pages.push({ pageNumber: 0, text: '', image: null, isCover: true });
    }
    completedImages++;
    setProgress(30 + Math.round((completedImages / totalImages) * 65));

    // Story pages
    for (let i = 0; i < storyContent.pages.length; i++) {
        const pageData = storyContent.pages[i];
        setLoadingText(`Illustrating page ${i + 1} of ${storyContent.pages.length}...`);

        try {
            const pageRefs = [];
            if (coverImageUrl) pageRefs.push(coverImageUrl);
            if (pageData.location && locationAnchors[pageData.location]) pageRefs.push(locationAnchors[pageData.location]);
            const imageUrl = await generatePageImage(
                pageData.imagePrompt, i + 1, photoPreview, childName, characterDescription,
                {
                    characterOutfit: storyContent.characterOutfit,
                    locations: storyContent.locations,
                    currentLocation: pageData.location,
                    characters: storyContent.characters || {},
                    props: storyContent.props || {},
                    propsPresent: pageData.propsPresent || []
                },
                undefined,
                pageRefs
            );
            if (imageUrl && pageData.location && !locationAnchors[pageData.location]) {
                locationAnchors[pageData.location] = imageUrl;
            }
            pages.push({ pageNumber: pageData.pageNumber, text: pageData.text, image: imageUrl });
        } catch (error) {
            console.warn(`Page ${i + 1} image failed:`, error.message);
            pages.push({ pageNumber: pageData.pageNumber, text: pageData.text, image: null });
        }
        completedImages++;
        setProgress(30 + Math.round((completedImages / totalImages) * 65));
    }

    return pages;
}

export default function StoryCreator({ onClose, onStoryGenerated, onPageUpdate }) {
    const [step, setStep] = useState(1);
    const [photo, setPhoto] = useState(null);
    const [photoPreview, setPhotoPreview] = useState(null);
    // Prefill from the landing-page quick-start builder (if the visitor used it)
    const draft = (() => {
        try { return JSON.parse(localStorage.getItem('lumifables:draft')) || null; }
        catch { return null; }
    })();
    const [childName, setChildName] = useState(draft?.childName || '');
    const [childAge, setChildAge] = useState(draft?.childAge || '');
    const [storyPrompt, setStoryPrompt] = useState(draft?.storyPrompt || '');
    const [loadingText, setLoadingText] = useState('');
    const [error, setError] = useState(null);

    const handleFileChange = (e) => {
        const file = e.target.files[0];
        if (file) {
            if (!file.type.startsWith('image/')) {
                alert('Please upload an image file');
                return;
            }
            if (file.size > 10 * 1024 * 1024) {
                alert('File size must be less than 10MB');
                return;
            }

            setPhoto(file);
            const reader = new FileReader();
            reader.onload = (e) => setPhotoPreview(e.target.result);
            reader.readAsDataURL(file);
        }
    };

    const [progress, setProgress] = useState(0);
    const [consent, setConsent] = useState(false);

    const handleGenerate = async () => {
        if (!childName || !storyPrompt || !childAge) {
            alert('Please fill in all fields');
            return;
        }
        if (!consent) {
            alert('Please confirm you are the parent or legal guardian of the child in this photo.');
            return;
        }

        setStep(3);
        setProgress(5);

        try {
            const pageCount = 24;

            // Step 1 & 2: Parallelize photo analysis AND story generation for speed!
            setLoadingText('Preparing your magical story...');

            const [characterDescription, storyContent] = await Promise.all([
                // Photo analysis (with timeout, non-blocking failure)
                analyzePersonPhoto(photoPreview, childName, childAge)
                    .catch(err => {
                        console.warn('Character analysis skipped:', err.message);
                        return null;
                    }),
                // Story generation
                generateStoryContent(childName, storyPrompt, pageCount, childAge)
            ]);

            setProgress(25);
            setLoadingText('Story created! Starting illustrations...');

            // Create story shell with placeholder pages (all marked as loading)
            const coverPage = {
                pageNumber: 0,
                text: '',
                image: null,
                isCover: true,
                isLoading: true
            };

            const storyPages = storyContent.pages.map(page => ({
                pageNumber: page.pageNumber,
                text: page.text,
                image: null,
                isLoading: true
            }));

            const story = {
                id: Date.now().toString(),
                title: storyContent.title,
                childName: childName,
                pages: [coverPage, ...storyPages],
                createdAt: new Date().toISOString(),
                saved: false,
                isGenerating: true  // Flag for viewer to show generation in progress
            };

            // Show story viewer IMMEDIATELY with loading placeholders!
            onStoryGenerated(story);

            // Now generate images one-by-one, updating each page as it completes
            const totalImages = storyContent.pages.length + 1;
            let completedImages = 0;

            // Generate cover first
            let coverImageUrl = null;
            const locationAnchors = {};
            let failedImages = 0;
            let firstImageError = null;
            try {
                const coverUrl = await generatePageImageWithRetry(
                    `Create a stunning storybook cover illustration. The cover should show ${childName} as the main character in an exciting pose or scene that captures the essence of the story. Style: vibrant, child-friendly, professional children's book cover art. Leave calm, empty space at the top of the image - the title is printed there later. Do not render any title, words, or letters on the cover.`,
                    0, photoPreview, childName, characterDescription,
                    {
                        characterOutfit: storyContent.characterOutfit,
                        locations: storyContent.locations,
                        currentLocation: storyContent.locations?.[0] || 'magical setting',
                        characters: storyContent.characters || {},
                        props: storyContent.props || {}
                    },
                    childAge
                );
                coverImageUrl = coverUrl;
                completedImages++;
                onPageUpdate(0, coverUrl, completedImages === totalImages);
            } catch (error) {
                console.warn('Cover generation failed:', error.message);
                failedImages++;
                if (!firstImageError) firstImageError = error.message;
                completedImages++;
                onPageUpdate(0, null, completedImages === totalImages);
            }

            // Generate story pages one-by-one
            for (let i = 0; i < storyContent.pages.length; i++) {
                const pageData = storyContent.pages[i];

                try {
                    const pageRefs = [];
                    if (coverImageUrl) pageRefs.push(coverImageUrl);
                    if (pageData.location && locationAnchors[pageData.location]) pageRefs.push(locationAnchors[pageData.location]);
                    const imageUrl = await generatePageImageWithRetry(
                        pageData.imagePrompt,
                        pageData.pageNumber,
                        photoPreview,
                        childName,
                        characterDescription,
                        {
                            characterOutfit: storyContent.characterOutfit,
                            locations: storyContent.locations,
                            currentLocation: pageData.location,
                            characters: storyContent.characters || {},
                            props: storyContent.props || {},
                            propsPresent: pageData.propsPresent || []
                        },
                        childAge,
                        pageRefs
                    );
                    if (imageUrl && pageData.location && !locationAnchors[pageData.location]) {
                        locationAnchors[pageData.location] = imageUrl;
                    }
                    completedImages++;
                    onPageUpdate(pageData.pageNumber, imageUrl, completedImages === totalImages);
                } catch (error) {
                    console.warn(`Page ${pageData.pageNumber} image failed:`, error.message);
                    failedImages++;
                    if (!firstImageError) firstImageError = error.message;
                    completedImages++;
                    onPageUpdate(pageData.pageNumber, null, completedImages === totalImages);
                }
            }

            // All done! (viewer will update isGenerating: false from the last onPageUpdate)
            //
            // If EVERY illustration failed, the viewer would otherwise open
            // as a "ready" book of placeholder panels with the reason buried
            // in the console. Surface it on the error step instead, so
            // closing the viewer lands on an explanation, not silence.
            if (failedImages >= totalImages) {
                setError({
                    title: 'Illustrations failed',
                    message: `None of the illustrations could be generated.\n\nFirst error: ${firstImageError || 'unknown error'}\n\nPlease try again in a moment.`
                });
                setStep(4);
            }

        } catch (error) {
            console.error('Error generating story:', error);
            console.error('Full error details:', {
                message: error.message,
                stack: error.stack,
                response: error.response
            });

            let errorTitle = 'Story Generation Error';
            let errorMessage = `${error.message}\n\nPlease check the browser console (F12) for more details, or contact support with this error.`;

            if (error.message.includes('Image generation failed')) {
                errorTitle = 'Image Generation Issue';
                errorMessage = `Image generation failed: ${error.message}\n\nThis might be due to API rate limits or temporary service issues. Please try again in a moment.`;
            } else if (error.message.includes('API key')) {
                errorTitle = 'API Configuration Error';
                errorMessage = `API key issue: ${error.message}\n\nPlease check Netlify environment variables.`;
            } else if (error.message.includes('Story generation failed')) {
                errorTitle = 'Story Generation Failed';
                errorMessage = `Story creation error: ${error.message}\n\nPlease try a different theme or simplify your request.`;
            } else if (error.message.includes('rate limit') || error.message.includes('429')) {
                errorTitle = 'Rate Limit Reached';
                errorMessage = 'Too many requests. Please wait a moment before trying again.';
            } else if (error.message.includes('credits') || error.message.includes('402')) {
                errorTitle = 'Insufficient Credits';
                errorMessage = 'API quota exceeded. Check your usage at aistudio.google.com';
            }

            setError({ title: errorTitle, message: errorMessage });
            setStep(4);
        }
    };

    return (
        <div className="page-container">
            <div className="story-creator-page">
                <div className="story-creator">
                    {step === 1 && (
                        <div className="creator-step">
                            <div className="step-header">
                                <button className="back-link" onClick={onClose}>← Back to Home</button>
                                <h3 className="step-title">Upload Your Child's Photo</h3>
                            </div>
                            <p className="step-description">Choose a clear, well-lit photo where your child's face is visible</p>

                            <div className="photo-tips">
                                <span className="tip-icon">✨</span>
                                <span className="tip-text"><strong>Tip:</strong> Clear, close-up photos without hats or sunglasses work best for creating a consistent character!</span>
                            </div>

                            {!photoPreview ? (
                                <div className="upload-zone" onClick={() => document.getElementById('photo-input').click()}>
                                    <input
                                        type="file"
                                        id="photo-input"
                                        accept="image/*"
                                        onChange={handleFileChange}
                                        style={{ display: 'none' }}
                                    />
                                    <div className="upload-icon">📸</div>
                                    <p className="upload-text">Click to upload or drag and drop</p>
                                    <p className="upload-hint">PNG, JPG up to 10MB</p>
                                </div>
                            ) : (
                                <div className="preview-container">
                                    <img src={photoPreview} alt="Preview" />
                                    <button className="change-photo-btn" onClick={() => {
                                        setPhoto(null);
                                        setPhotoPreview(null);
                                    }}>
                                        Change Photo
                                    </button>
                                </div>
                            )}

                            <button
                                className="next-btn"
                                onClick={() => setStep(2)}
                                disabled={!photo}
                            >
                                Next: Story Details
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                    <path d="M5 12h14m-7-7l7 7-7 7"></path>
                                </svg>
                            </button>
                        </div>
                    )}

                    {step === 2 && (
                        <div className="creator-step">
                            <h3 className="step-title">Tell Us About Your Story</h3>
                            <p className="step-description">What magical adventure should we create?</p>

                            <div className="form-row" style={{ display: 'flex', gap: '1rem' }}>
                                <div className="form-group" style={{ flex: 1 }}>
                                    <label htmlFor="childName">Child's Name</label>
                                    <input
                                        type="text"
                                        id="childName"
                                        value={childName}
                                        onChange={(e) => setChildName(e.target.value)}
                                        placeholder="Enter hero's name"
                                        required
                                    />
                                </div>
                                <div className="form-group" style={{ width: '120px' }}>
                                    <label htmlFor="childAge">Age</label>
                                    <input
                                        type="number"
                                        id="childAge"
                                        value={childAge}
                                        onChange={(e) => setChildAge(e.target.value)}
                                        placeholder="Age"
                                        min="1"
                                        max="16"
                                        required
                                    />
                                </div>
                            </div>

                            <div className="form-group">
                                <label htmlFor="storyPrompt">Story Theme</label>
                                <textarea
                                    id="storyPrompt"
                                    value={storyPrompt}
                                    onChange={(e) => setStoryPrompt(e.target.value)}
                                    rows="4"
                                    placeholder="e.g., A brave knight rescuing a dragon, A space explorer discovering new planets..."
                                    required
                                />
                            </div>

                            <div className="form-group">
                                <label>Story Length</label>
                                <div className="radio-group">
                                    <div className="radio-option">
                                        <span className="radio-label">
                                            <strong>Full picture book</strong>
                                            <small>24 story pages</small>
                                        </span>
                                    </div>
                                </div>
                            </div>

                            <div className="consent-group">
                                <label className="consent-label">
                                    <input
                                        type="checkbox"
                                        checked={consent}
                                        onChange={(e) => setConsent(e.target.checked)}
                                    />
                                    <span>
                                        I am the parent or legal guardian of the child in this
                                        photo, and I agree to the{' '}
                                        <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>{' '}
                                        and{' '}
                                        <a href="/terms.html" target="_blank" rel="noopener">Terms of Service</a>.
                                    </span>
                                </label>
                            </div>

                            <div className="button-group">
                                <button className="back-btn" onClick={() => setStep(1)}>
                                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                        <path d="M19 12H5m7 7l-7-7 7-7"></path>
                                    </svg>
                                    Back
                                </button>
                                <button className="generate-btn" onClick={handleGenerate}>
                                    <span className="button-text">Generate Story ✨</span>
                                </button>
                            </div>
                        </div>
                    )}

                    {step === 3 && (
                        <div className="creator-step">
                            <h3 className="step-title">Your Story is Being Created!</h3>
                            <div className="loading-animation">
                                <div className="book-loader">
                                    <div className="book">
                                        <div className="page"></div>
                                        <div className="page"></div>
                                        <div className="page"></div>
                                    </div>
                                </div>
                                <div className="progress-container">
                                    <div className="progress-bar">
                                        <div
                                            className="progress-fill"
                                            style={{ width: `${progress}%` }}
                                        ></div>
                                    </div>
                                    <div className="progress-percentage">{progress}%</div>
                                </div>
                                <p className="loading-text">{loadingText}</p>
                                <p className="loading-warning" style={{
                                    fontSize: '0.9rem',
                                    color: '#D4AF37',
                                    marginTop: '1rem',
                                    textAlign: 'center'
                                }}>
                                    ⏱️ This might take about 25 minutes — we're illustrating a full 24-page book. Please don't close your browser!
                                </p>
                            </div>
                        </div>
                    )}

                    {step === 4 && error && (
                        <div className="creator-step">
                            <h3 className="step-title" style={{ color: '#ff6b6b' }}>
                                ❌ {error.title || 'Something went wrong'}
                            </h3>
                            <div style={{
                                background: 'rgba(255, 107, 107, 0.1)',
                                border: '1px solid rgba(255, 107, 107, 0.3)',
                                borderRadius: '12px',
                                padding: '1.5rem',
                                marginTop: '1rem',
                                textAlign: 'left'
                            }}>
                                <p style={{ whiteSpace: 'pre-wrap', marginBottom: '1rem' }}>
                                    {error.message}
                                </p>
                            </div>
                            <div className="button-group" style={{ marginTop: '2rem' }}>
                                <button className="back-btn" onClick={onClose}>
                                    ← Back to Home
                                </button>
                                <button className="generate-btn" onClick={() => {
                                    setError(null);
                                    setStep(2);
                                    setProgress(0);
                                }}>
                                    Try Again
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
