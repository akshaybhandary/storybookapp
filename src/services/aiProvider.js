// AI provider — NanoGPT only.
//
// NanoGPT runs every model this app needs (gpt-4o-mini for story text and photo
// analysis, Seedream 5.5 for illustrations) and the key stays server-side in
// the nanogpt-job-background function. OpenRouter and Google were removed as
// providers: keeping a second paid proxy open doubled the attack surface and
// the Google key was never configured, so that path could only ever 500.
//
// The function signatures here are the ones the UI already calls; provider
// selection, the multi-provider retry cascade and the OpenRouter fallback are
// gone with the providers themselves.

import * as nanoGptAPI from './nanoGptAPI';
import logger from '../utils/logger';

export const AI_PROVIDERS = {
    NANOGPT: 'nanogpt'
};

/**
 * The active provider. Kept as a function because callers display it and a
 * second provider may come back later.
 */
export function getCurrentProvider() {
    return AI_PROVIDERS.NANOGPT;
}

/**
 * In development NanoGPT can be called directly with a key from localStorage;
 * in production the Netlify function holds the key and this returns null.
 */
function getProviderApiKey() {
    if (import.meta.env.PROD) return null;
    try {
        return localStorage.getItem('nanogpt_api_key');
    } catch {
        return null;
    }
}

function requireDevKey() {
    if (!import.meta.env.PROD && !getProviderApiKey()) {
        throw new Error('Please set your NanoGPT API key in settings');
    }
}

/**
 * Generate story content.
 * Signature is unchanged for callers: (childName, storyPrompt, pageCount, childAge, onProgress)
 */
export async function generateStoryContent(childName, storyPrompt, pageCount, childAge, onProgress = null) {
    logger.info('PROVIDER', 'Generating story', { provider: AI_PROVIDERS.NANOGPT, pageCount, childAge });
    try {
        requireDevKey();
        return await nanoGptAPI.generateStoryContent(
            childName,
            storyPrompt,
            pageCount,
            getProviderApiKey(),
            childAge,
            onProgress
        );
    } catch (error) {
        logger.error('PROVIDER', 'Story generation failed', error);
        throw error;
    }
}

/**
 * Analyze the child's photo for character description.
 */
export async function analyzePersonPhoto(photoBase64, personName, childAge) {
    logger.info('PROVIDER', 'Analyzing photo', { provider: AI_PROVIDERS.NANOGPT, childAge });
    try {
        requireDevKey();
        return await nanoGptAPI.analyzePersonPhoto(
            photoBase64,
            personName,
            getProviderApiKey(),
            childAge
        );
    } catch (error) {
        logger.error('PROVIDER', 'Photo analysis failed', error);
        throw error;
    }
}

/**
 * Generate one page illustration.
 * Signature is unchanged for callers: (imagePrompt, pageNumber, childPhoto,
 * childName, characterDescription, storyContext, childAge, referenceImages)
 */
export async function generatePageImage(
    imagePrompt,
    pageNumber = 0,
    childPhoto = null,
    childName = '',
    characterDescription = null,
    storyContext = null,
    childAge = null,
    referenceImages = []
) {
    try {
        requireDevKey();
        return await nanoGptAPI.generatePageImage(
            imagePrompt,
            getProviderApiKey(),
            pageNumber,
            childPhoto,
            childName,
            characterDescription,
            storyContext,
            childAge,
            referenceImages
        );
    } catch (error) {
        logger.error('PROVIDER', `Image generation failed on page ${pageNumber}`, error);
        throw error;
    }
}
