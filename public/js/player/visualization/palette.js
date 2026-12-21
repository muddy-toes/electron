/*
 * The visualizations' colours: the left and right channels', the text's and the
 * Lissajous figure's. p5's color() is there once p5 has started, so they are made in
 * its setup().
 */

export let leftColor;
export let rightColor;
export let textColor;
export let lissajousColor;

export function makePalette() {
    leftColor = color(3, 169, 244);
    rightColor = color(139, 195, 74);
    textColor = color(255, 255, 255);
    lissajousColor = color(255, 0, 0);
}
