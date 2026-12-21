/*
 * A rider's traffic light: green, yellow or red, for the driver to see. The rider page
 * sends the pick to the server.
 */

export function initTrafficLight() {
    // A playlist session's page, or one with the traffic light turned off, has none
    const trafficLight = document.querySelector('#traffic-light');
    if (!trafficLight) return;
    const buttons = trafficLight.querySelectorAll('button');

    buttons.forEach(button => {
        button.addEventListener('click', () => {
            buttons.forEach(otherButton => {
                if (otherButton !== button) {
                    otherButton.classList.remove('active');
                }
            });
            button.classList.add('active');
            $(window).trigger('traffic-light');
        });
    });
}
