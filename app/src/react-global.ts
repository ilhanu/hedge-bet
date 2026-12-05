// The design-system bundle is a browser IIFE that reads React from window.
import * as React from 'react';
(window as unknown as { React: typeof React }).React = React;
