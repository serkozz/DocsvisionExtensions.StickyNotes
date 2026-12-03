import { BaseControlParams, BaseControl, BaseControlState } from "@docsvision/webclient/System/BaseControl";
import { ControlImpl } from "@docsvision/webclient/System/ControlImpl";
import StickyNotes from "./StickyNotes";
import React from "react";

export class StickyNotesControlParams extends BaseControlParams {
}

export interface StickyNotesControlState extends StickyNotesControlParams, BaseControlState {
}

export class StickyNotesControl extends BaseControl<StickyNotesControlParams, StickyNotesControlState> {

    protected createParams() {
        return new StickyNotesControlParams();
    }

    protected createImpl() {
        return new ControlImpl(this.props, this.state, this.renderControl.bind(this));
    }

    renderControl() {
        return <StickyNotes/>
    }
}

    