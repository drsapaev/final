"""Administrator setup and simulation without bookings or publication."""

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_active_roles
from app.models.user import User
from app.schemas.clinic_wizard import Selection, WizardPreview, WizardSave, WizardState
from app.services import clinic_wizard

router = APIRouter(prefix="/clinic-wizard")
admin = require_active_roles("Admin")


@router.get("", response_model=WizardState)
def get_wizard(db: Session = Depends(get_db), actor: User = Depends(admin)):
    return clinic_wizard.read(db)


@router.put("", response_model=WizardState)
def save_progress(
    data: WizardSave, db: Session = Depends(get_db), actor: User = Depends(admin)
):
    return clinic_wizard.save(db, data, actor)


@router.post("/check", response_model=WizardPreview)
def check_routes(
    data: Selection, db: Session = Depends(get_db), actor: User = Depends(admin)
):
    return clinic_wizard.preview(db, data.selected)
