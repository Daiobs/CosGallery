import 'vidstack/player/styles/base.css';
import 'vidstack/player/styles/default/sliders.css';
import 'vidstack/player';

import {
  MediaFullscreenButtonElement,
  MediaMuteButtonElement,
  MediaPlayButtonElement,
  MediaPosterElement,
  MediaSliderPreviewElement,
  MediaSliderThumbnailElement,
  MediaSliderValueElement,
  MediaTimeSliderElement,
  defineCustomElement
} from 'vidstack/elements';

defineCustomElement(MediaPosterElement);
defineCustomElement(MediaPlayButtonElement);
defineCustomElement(MediaMuteButtonElement);
defineCustomElement(MediaFullscreenButtonElement);
defineCustomElement(MediaTimeSliderElement);
defineCustomElement(MediaSliderPreviewElement);
defineCustomElement(MediaSliderThumbnailElement);
defineCustomElement(MediaSliderValueElement);
