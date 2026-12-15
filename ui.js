// Replaces inline onsubmit/onerror handlers so the Content-Security-Policy can block all inline event handlers.

// <form data-confirm="Are you sure?"> asks before submitting
document.addEventListener('submit', function (event) {
    var form = event.target;
    if (form && form.hasAttribute && form.hasAttribute('data-confirm')) {
        if (!window.confirm(form.getAttribute('data-confirm'))) {
            event.preventDefault();
        }
    }
});

// <img data-hide-on-error> disappears if the image cannot be loaded
function hideBrokenImage(img) {
    img.style.display = 'none';
}
document.addEventListener('error', function (event) {
    var el = event.target;
    if (el && el.tagName === 'IMG' && el.hasAttribute('data-hide-on-error')) {
        hideBrokenImage(el);
    }
}, true);
window.addEventListener('load', function () {
    document.querySelectorAll('img[data-hide-on-error]').forEach(function (img) {
        if (img.complete && img.naturalWidth === 0) hideBrokenImage(img);
    });
});
