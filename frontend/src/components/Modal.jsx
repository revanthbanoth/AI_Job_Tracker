import { useRef, useEffect } from "react";
import { X } from "lucide-react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";

const Modal = ({ isOpen, onClose, title, children, maxWidth = 'max-w-lg' }) => {
    const modalRef = useRef(null);

    useEffect(() => {
        const handleOutsideClick = (event) => {
            if (modalRef.current && !modalRef.current.contains(event.target)) {
                onClose();
            }
        };
        if (isOpen) {
            document.addEventListener('mousedown', handleOutsideClick);
        }
        return () => {
            document.removeEventListener('mousedown', handleOutsideClick);
        };
    }, [isOpen, onClose]);

    // Ensure document.body exists (SSR safety check, though this is SPA)
    if (typeof document === 'undefined') return null;

    return createPortal(
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="fixed inset-0 bg-black/40 dark:bg-black/70 backdrop-blur-xs z-[100] flex items-center justify-center p-3 sm:p-4"
                >
                    <motion.div
                        initial={{ scale: 0.95, opacity: 0, y: 10 }}
                        animate={{ scale: 1, opacity: 1, y: 0 }}
                        exit={{ scale: 0.95, opacity: 0, y: 10 }}
                        ref={modalRef}
                        className={`bg-card border border-border rounded-card w-full ${maxWidth} shadow-warm-lg overflow-hidden relative max-h-[90vh] flex flex-col`}
                    >
                        <div className="flex items-start sm:items-center justify-between gap-3 px-4 py-4 sm:px-6 sm:py-5 border-b border-border shrink-0 bg-card">
                            <h3 className="text-lg sm:text-xl font-serif font-bold text-text tracking-tight min-w-0 flex-1">{title}</h3>
                            <button
                                onClick={onClose}
                                aria-label="Close dialog"
                                className="p-2 -mr-1 hover:bg-black/5 dark:hover:bg-white/5 rounded-full transition-colors text-muted hover:text-text cursor-pointer shrink-0"
                            >
                                <X size={20} />
                            </button>
                        </div>
                        <div className="p-4 sm:p-6 overflow-y-auto overflow-x-hidden">
                            {children}
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>,
        document.body
    );
};

export default Modal;
