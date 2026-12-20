import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as ShellEntry from 'resource:///org/gnome/shell/ui/shellEntry.js';

export function nameDialog({validate, accept}) {
    const dialog = new ModalDialog.ModalDialog({styleClass: 'open-spaces-dialog'});
    const content = new Dialog.MessageDialogContent({
        title: 'Save Current Profile',
        description: 'The profile saves display settings and the positions of open windows.',
    });
    dialog.contentLayout.add_child(content);
    const entry = new St.Entry({hint_text: 'For example: “Laptop”, “Work”, “External only”', can_focus: true, x_expand: true});
    entry.clutter_text.set_max_length(64);
    ShellEntry.addContextMenu(entry);
    dialog.contentLayout.add_child(entry);
    const errorLabel = new St.Label({text: '', style_class: 'open-spaces-error'});
    dialog.contentLayout.add_child(errorLabel);
    dialog.addButton({label: 'Cancel', action: () => dialog.close(), key: Clutter.KEY_Escape});
    let replacement = null;
    let save, update;
    const reset = (error = '') => {
        replacement = null;
        errorLabel.text = error;
        update.hide();
        save.show();
    };
    const checked = name => {
        try { return validate(name); }
        catch (error) { return error?.message || 'Could not read profiles.'; }
    };
    const submit = () => {
        if (replacement)
            return; // Repeated Enter on the name entry cannot overwrite a profile.
        const name = entry.get_text().trim();
        const result = checked(name);
        if (typeof result === 'string') {
            reset(result);
            return;
        }
        if (result) {
            replacement = {id: result.id, name};
            errorLabel.text = 'A profile with this name already exists. Update it with the current configuration?';
            save.hide();
            update.show();
            return;
        }
        dialog.close();
        accept(name);
    };
    save = dialog.addButton({label: 'Save', action: submit, default: true});
    update = dialog.addButton({label: 'Update Profile', action: () => {
        if (!replacement)
            return;
        const name = entry.get_text().trim();
        const result = checked(name);
        if (name !== replacement.name || result?.id !== replacement.id) {
            reset('The profile changed. Check its name and confirm again.');
            return;
        }
        const id = replacement.id;
        dialog.close();
        accept(name, id);
    }});
    update.hide();
    entry.clutter_text.connect('activate', submit);
    entry.clutter_text.connect('text-changed', () => reset());
    dialog.setInitialKeyFocus(entry);
    // Do not select text after the opening animation: it may already be user input.
    dialog.open();
    return dialog;
}
