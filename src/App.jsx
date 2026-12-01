import { useState, useEffect } from 'react';
import Hero from './components/Hero';
import StoryCreator from './components/StoryCreator';
import StoryViewer from './components/StoryViewer';
import Library from './components/Library';
import Navbar from './components/Navbar';
import { getSavedStories } from './services/storageService';
import { loadBookFromServer, markPaid, verifyPurchase } from './services/bookStore';
import './index.css';

function App() {
  const [activeModal, setActiveModal] = useState(null);
  const [currentStory, setCurrentStory] = useState(null);
  const [libraryCount, setLibraryCount] = useState(0);
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') || 'dark');
  const [checkoutNotice, setCheckoutNotice] = useState(null); // 'success' | 'cancelled'

  // Stripe Checkout returns the visitor to
  // /?checkout=success&session_id=cs_... . The URL proves nothing on its own,
  // so on success we ask Stripe (through verify-purchase) whether that
  // session was actually paid, then reopen the book from the server copy.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get('checkout');
    const sessionId = params.get('session_id');
    if (checkout !== 'success' && checkout !== 'cancelled') return;

    // Clean the URL first so a refresh cannot replay the return.
    params.delete('checkout');
    params.delete('session_id');
    const query = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (query ? `?${query}` : ''));

    if (checkout === 'cancelled') {
      setCheckoutNotice('cancelled');
      return;
    }
    // ?checkout=success on its own proves nothing — anyone can type it. Only
    // claim a payment once Stripe has confirmed the session.
    if (!sessionId) {
      setCheckoutNotice('unconfirmed');
      return;
    }

    let cancelled = false;
    (async () => {
      let result;
      try {
        result = await verifyPurchase(sessionId);
      } catch (err) {
        // Could not reach Stripe, or the session id is not one of ours. Say
        // that, rather than claiming a payment we never confirmed.
        console.error('Could not verify the checkout session:', err);
        if (!cancelled) setCheckoutNotice('unconfirmed');
        return;
      }
      if (cancelled) return;
      if (!result.paid) {
        // Paid async methods can settle seconds later; tell the truth.
        setCheckoutNotice('pending');
        return;
      }

      setCheckoutNotice('success');
      if (result.bookRef) markPaid(result.bookRef, result);
      if (!result.bookRef) return;

      try {
        const { meta, pages } = await loadBookFromServer(result.bookRef);
        if (cancelled) return;
        setCurrentStory({
          id: result.bookRef,
          bookRef: result.bookRef,
          title: meta.title,
          childName: meta.childName,
          pages,
          isGenerating: false,
        });
        setActiveModal('viewer');
      } catch (err) {
        console.error('Restore after checkout failed:', err);
        if (!cancelled) setCheckoutNotice('restore-failed');
      }
    })();

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    // Apply theme to document
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => prev === 'dark' ? 'light' : 'dark');
  };

  useEffect(() => {
    // Update library count on mount
    updateLibraryCount();
  }, []);

  const updateLibraryCount = () => {
    const stories = getSavedStories();
    setLibraryCount(stories.length);
  };

  const openModal = (modalName) => {
    setActiveModal(modalName);
  };

  const closeModal = () => {
    setActiveModal(null);
  };

  const handleStoryGenerated = (story) => {
    setCurrentStory(story);
    closeModal();
    openModal('viewer');
  };

  // Called when a page image is generated (for progressive loading)
  const handlePageUpdate = (pageNumber, imageUrl, isComplete = false) => {
    setCurrentStory(prev => {
      if (!prev) return prev;

      const updatedPages = prev.pages.map(page => {
        if (page.pageNumber === pageNumber) {
          return { ...page, image: imageUrl, isLoading: false };
        }
        return page;
      });

      return {
        ...prev,
        pages: updatedPages,
        isGenerating: !isComplete
      };
    });
  };

  const handleStorySaved = () => {
    updateLibraryCount();
  };

  const handleViewStory = (story) => {
    setCurrentStory(story);
    closeModal();
    openModal('viewer');
  };

  return (
    <div className="app">
      <Navbar
        onCreateStory={() => openModal('creator')}
        onOpenLibrary={() => openModal('library')}
        libraryCount={libraryCount}
        theme={theme}
        onToggleTheme={toggleTheme}
        showNavLinks={!activeModal}
      />

      {checkoutNotice && (
        <div className={`checkout-banner ${checkoutNotice}`} role="status">
          <span>
            {checkoutNotice === 'success'
              ? '🎉 Payment received — your book is open below with downloads unlocked. A receipt is on its way by email.'
              : checkoutNotice === 'pending'
                ? 'Your payment is still being confirmed by Stripe. Refresh in a minute — nothing is lost, and you will not be charged twice.'
                : checkoutNotice === 'restore-failed'
                  ? 'Payment confirmed, but we could not reopen your book just now. Open My Library to find it, or reply to your receipt email and we will help.'
                  : checkoutNotice === 'unconfirmed'
                    ? 'This link does not match a payment we can confirm, so nothing has been unlocked. If you were charged, open My Library or reply to your receipt email and we will sort it out.'
                    : 'Checkout cancelled — no charge was made. Your book is still here whenever you\'re ready.'}
          </span>
          <button className="checkout-banner-close" onClick={() => setCheckoutNotice(null)} aria-label="Dismiss">&times;</button>
        </div>
      )}

      {/* Show Hero only when no full-page view is active */}
      {(!activeModal || activeModal === 'library') && (
        <Hero onCreateStory={() => openModal('creator')} />
      )}

      {activeModal === 'creator' && (
        <StoryCreator
          onClose={closeModal}
          onStoryGenerated={handleStoryGenerated}
          onPageUpdate={handlePageUpdate}
        />
      )}

      {activeModal === 'viewer' && currentStory && (
        <StoryViewer
          story={currentStory}
          onClose={closeModal}
          onStorySaved={handleStorySaved}
          isGenerating={currentStory.isGenerating || false}
        />
      )}

      {activeModal === 'library' && (
        <Library
          onClose={closeModal}
          onViewStory={handleViewStory}
          onStoryDeleted={updateLibraryCount}
        />
      )}


    </div>
  );
}

export default App;
