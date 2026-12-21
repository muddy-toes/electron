$(document).ready(function () {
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
});
