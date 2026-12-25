// What a collaborator will be able to do, said the same to who invites and to who is invited.
import { Icon } from "../../../design-system/components";
import { COWORK_CAN, COWORK_FOLDER_LATER } from "./coworkText";
import "./cowork.css";

export const CoworkCan = ({ title, folder }: { title: string; folder: boolean }) => <div className="bgc-can">
  <span>{title}</span>
  <ul>
    {COWORK_CAN.map((line) => <li key={line}><Icon name="check" />{line}</li>)}
    {folder && <li><Icon name="check" /><b>{COWORK_FOLDER_LATER}</b></li>}
  </ul>
</div>;
