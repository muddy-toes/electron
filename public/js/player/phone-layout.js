/*
 * The player on a phone (styles.css shows these below 700 px wide): the channels as
 * tabs, one at a time, and a STOP for both at the screen's foot. On a wider screen both
 * channels show side by side and the tabs and the bar are hidden.
 */

/** Marks a channel playing or not, for the dot on its tab */
export function showPlaying(channelName, playing) {
    $('#controls').attr(`data-${channelName}-playing`, String(playing));
}

/** Wires the tabs and the STOP bar */
export function initPhoneLayout() {
    $('.channel-tab').on('click', function () {
        const channel = $(this).data('channel');
        $('#controls').attr('data-active', channel);
        $('.channel-tab').each(function () {
            $(this).attr('aria-selected', String($(this).data('channel') === channel));
        });
    });

    // Both channels' own STOP, as Escape does
    $('#phone-stop-bar .stop-all-btn').on('click', () => {
        $('.channel-column .stop-btn').trigger('click');
    });
}
